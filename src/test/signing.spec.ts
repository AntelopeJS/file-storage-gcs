import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, test, type TestContext } from "node:test";
import { Storage } from "@google-cloud/storage";
import {
  CreateReadUrl,
  CreateUploadUrl,
  FileExists,
  GetFileMetadata,
  PromoteFile,
  type UploadRequest,
  WriteFile,
} from "@antelopejs/interface-file-storage";

import { serviceAccountCredentials } from "../credentials";
import { HttpClient } from "../http";
import { construct, destroy, type StorageConfig } from "../index";
import { encodeKey, signUrl } from "../signed-url";
import { openStandIn, PublicBucket } from "./backend";

const GoogleOrigin = "https://storage.googleapis.com";
const Body = "signed";
const OriginHeader = "x-goog-meta-antelope-promotion-origin";
const MetadataHost = "GCE_METADATA_HOST";
const CredentialsFile = "GOOGLE_APPLICATION_CREDENTIALS";
const Request: UploadRequest = {
  filename: "report.txt",
  mimetype: "text/plain",
  size: Body.length,
};

let backend: Awaited<ReturnType<typeof openStandIn>>;

before(async () => {
  backend = await openStandIn();
  await construct(backend.config);
});
afterEach(async () => {
  delete process.env[MetadataHost];
  delete process.env[CredentialsFile];
  destroy();
  await construct(backend.config);
});
after(async () => {
  destroy();
  await backend.close();
});

async function withoutKey(options: Partial<StorageConfig> = {}) {
  const { serviceAccountKey: _, ...storage } = backend.config.default;
  destroy();
  await construct({
    default: { ...storage, iamEndpoint: backend.standIn.origin, ...options },
  });
}

async function uploadAndRead(): Promise<void> {
  const upload = await CreateUploadUrl(Request);
  const { uploadUrl, headers, resourceKey } = upload;
  const answer = await fetch(uploadUrl, { method: "PUT", headers, body: Body });
  assert.equal(answer.status, 200);
  const { url } = await CreateReadUrl(resourceKey);
  assert.equal(await (await fetch(url)).text(), Body);
}

function signingAccount(url: string): string | undefined {
  return new URL(url).searchParams.get("X-Goog-Credential")?.split("/")[0];
}

void test("signs the same URL as Google's official client", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: 1_790_000_000_000 });
  const { keyAccount, privateKeyPem } = backend.standIn.identity;
  const http = new HttpClient(1);
  const signer = await serviceAccountCredentials(
    { clientEmail: keyAccount.email, privateKey: privateKeyPem },
    http,
  ).signer();
  const official = new Storage({
    projectId: "stand-in",
    credentials: { client_email: keyAccount.email, private_key: privateKeyPem },
  });
  const extensionHeaders = {
    "x-goog-if-generation-match": "0",
    "x-goog-content-length-range": "6,6",
    "x-goog-meta-filename": "report.txt",
  };
  for (const key of ["plain.txt", "a b/ü (1)!'*+&=.txt"]) {
    const file = official.bucket(PublicBucket).file(key);
    const [write] = await file.getSignedUrl({
      version: "v4",
      action: "write",
      expires: Date.now() + 600_000,
      contentType: "text/plain",
      extensionHeaders,
    });
    const [read] = await file.getSignedUrl({
      version: "v4",
      action: "read",
      expires: Date.now() + 600_000,
    });
    const shared = {
      origin: GoogleOrigin,
      path: `/${PublicBucket}/${encodeKey(key)}`,
      expiresIn: 600,
    };
    const headers = { "Content-Type": "text/plain", ...extensionHeaders };
    assert.equal(
      await signUrl({ ...shared, method: "PUT", headers }, signer),
      write,
    );
    assert.equal(
      await signUrl({ ...shared, method: "GET", headers: {} }, signer),
      read,
    );
  }
  http.destroy();
});

void test("an upload URL accepts only the declared type and size", async () => {
  const { uploadUrl, headers } = await CreateUploadUrl(Request);
  assert.equal(headers["Content-Length"], String(Body.length));
  const { "Content-Length": _, ...signed } = headers;
  const longer = await fetch(uploadUrl, {
    method: "PUT",
    headers: signed,
    body: `${Body}!`,
  });
  assert.equal(longer.status, 400);
  const retyped = await fetch(uploadUrl, {
    method: "PUT",
    headers: { ...headers, "Content-Type": "text/html" },
    body: Body,
  });
  assert.equal(retyped.status, 403);
});

void test("an upload URL accepts a type with extra whitespace", async () => {
  for (const mimetype of ["text/plain;  charset=utf-8", "text/plain;\tq=1 "]) {
    const { uploadUrl, headers } = await CreateUploadUrl({
      ...Request,
      mimetype,
    });
    const answer = await fetch(uploadUrl, {
      method: "PUT",
      headers,
      body: Body,
    });
    assert.equal(answer.status, 200);
  }
});

void test("an upload cannot claim to be promoted", async () => {
  const { uploadUrl, headers } = await CreateUploadUrl({
    ...Request,
    metadata: {
      "ANTELOPE-PROMOTION-ORIGIN": "forged",
      "antelope-promotion-extra": "forged",
      custom: "kept",
    },
  });
  assert.equal(headers[OriginHeader], "unpromoted");
  assert.equal(headers["x-goog-meta-antelope-promotion-extra"], undefined);
  assert.equal(headers["x-goog-meta-custom"], "kept");
  for (const forged of [
    { [OriginHeader]: "forged" },
    { "x-goog-meta-antelope-promotion-extra": "forged" },
  ]) {
    const answer = await fetch(uploadUrl, {
      method: "PUT",
      headers: { ...headers, ...forged },
      body: Body,
    });
    assert.equal(answer.status, 403);
  }
});

void test("metadata that a header cannot carry survives an upload and a promotion", async () => {
  const filename = "résumé – 履歴書.txt";
  const metadata = {
    tenantId: "t",
    note: "  two  spaces\nand a line ",
    encoded: "=?UTF-8?B?YQ==?=",
    empty: "",
  };
  const request = { ...Request, filename, metadata, staging: true };
  const { uploadUrl, headers, resourceKey } = await CreateUploadUrl(request);
  const answer = await fetch(uploadUrl, { method: "PUT", headers, body: Body });
  assert.equal(answer.status, 200);
  const promoted = await PromoteFile(resourceKey);
  const written = await WriteFile(request, Buffer.from(Body));
  for (const key of [promoted.resourceKey, written.resourceKey]) {
    const stored = await GetFileMetadata(key);
    assert.equal(stored.filename, filename);
    assert.equal(stored.metadata?.tenantid, "t");
    assert.equal(stored.metadata.note, metadata.note);
    assert.equal(stored.metadata.encoded, metadata.encoded);
    assert.equal(stored.metadata.empty, "");
  }
});

void test("metadata and types that no header can hold are refused", async () => {
  for (const request of [
    { ...Request, metadata: { tenantId: "a", tenantid: "b" } },
    { ...Request, metadata: { "two words": "a" } },
    { ...Request, mimetype: "text/plain\nx-goog-acl:public-read" },
  ]) {
    await assert.rejects(CreateUploadUrl(request));
    await assert.rejects(WriteFile(request, Buffer.from(Body)));
  }
});

void test("only a lifetime that Cloud Storage accepts gets a URL", async () => {
  for (const lifetime of [604_801, 0, -5, 90.5, NaN])
    await assert.rejects(CreateReadUrl("a.txt", lifetime), RangeError);
  for (const lifetime of [1, 604_800])
    await assert.doesNotReject(CreateReadUrl("a.txt", lifetime));
});

void test("a storage opens only with a usable key", async () => {
  const { default: storage } = backend.config;
  const serviceAccountKey = { clientEmail: "a@b", privateKey: "not a key" };
  await assert.rejects(
    construct({ default: { ...storage, serviceAccountKey } }),
  );
});

void test("workload identity signs through the IAM API", async () => {
  const { standIn } = backend;
  process.env[MetadataHost] = new URL(standIn.origin).host;
  await withoutKey();
  await uploadAndRead();
  const { email } = standIn.identity.workloadAccount;
  assert.equal(signingAccount((await CreateReadUrl("a.txt")).url), email);
  assert.ok(
    standIn.requests.includes(
      `POST /v1/projects/-/serviceAccounts/${encodeURIComponent(email)}:signBlob`,
    ),
  );
});

async function useFederatedCredentials(context: TestContext): Promise<void> {
  const { origin, identity } = backend.standIn;
  const folder = await mkdtemp(join(tmpdir(), "gcs-federation-"));
  context.after(() => rm(folder, { recursive: true }));
  const subject = join(folder, "subject-token");
  await writeFile(subject, identity.subjectToken);
  const file = join(folder, "credentials.json");
  await writeFile(
    file,
    JSON.stringify({
      type: "external_account",
      audience: "//iam.googleapis.com/projects/1/providers/stand-in",
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      token_url: `${origin}/v1/token`,
      credential_source: { file: subject },
    }),
  );
  process.env[CredentialsFile] = file;
}

void test("federated credentials sign as the configured account", async (context) => {
  await useFederatedCredentials(context);
  await withoutKey();
  await assert.rejects(CreateUploadUrl(Request), /signingServiceAccount/);
  const { email } = backend.standIn.identity.workloadAccount;
  await withoutKey({ signingServiceAccount: email });
  await uploadAndRead();
  assert.equal(signingAccount((await CreateReadUrl("a.txt")).url), email);
});

void test("credentials work again after an exchange that never answered", async (context) => {
  await useFederatedCredentials(context);
  await withoutKey({ requestTimeout: 0.5 });
  backend.standIn.fault = ({ path }) =>
    path === "/v1/token" ? "hang" : undefined;
  await assert.rejects(FileExists("absent"), /credentials gave no answer/);
  backend.standIn.fault = () => undefined;
  assert.equal(await FileExists("absent"), false);
});

void test("credentials that never answer end in a bounded time", async () => {
  process.env[MetadataHost] = new URL(backend.standIn.origin).host;
  await withoutKey({ requestTimeout: 0.2 });
  backend.standIn.fault = () => "hang";
  const start = performance.now();
  await assert.rejects(
    GetFileMetadata(randomUUID()),
    /credentials gave no answer/,
  );
  assert.ok(performance.now() - start < 2000);
  backend.standIn.fault = () => undefined;
});
