import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { text } from "node:stream/consumers";
import { after, afterEach, before, test, type TestContext } from "node:test";
import {
  CreateUploadUrl,
  DeleteFile,
  FileConflictError,
  FileExists,
  type PresignedUploadResponse,
  PromoteFile,
  ReadFile,
  stripStagingPrefix,
  WriteFile,
} from "@antelopejs/interface-file-storage";

import { hasStatus } from "../http";
import { construct, destroy, getStorage } from "../index";
import { type Backend, openBackend, PrivateBucket } from "./backend";
import type { GcsStandIn } from "./gcs/stand-in";
import { bytes } from "./gcs/objects";

const Original = "first";
const Replacement = "later";
const PreconditionFailed = 412;
const Forbidden = 403;
const Request = {
  filename: "report.txt",
  mimetype: "text/plain",
  size: Original.length,
  path: "overwrite-tests",
  visibility: "private",
  staging: true,
} as const;

let backend: Backend;
const cleanup = new Set<string>();

before(async () => {
  backend = await openBackend();
  await construct(backend.config);
});
afterEach(async () => {
  if (backend.standIn) backend.standIn.fault = () => undefined;
  await Promise.all([...cleanup].map((key) => DeleteFile(key)));
  cleanup.clear();
});
after(async () => {
  destroy();
  await backend.close();
});

/** The stand-in, for a case that must interfere with a request; skips without it. */
function requireStandIn(context: TestContext): GcsStandIn | undefined {
  if (!backend.standIn) context.skip("needs the stand-in");
  return backend.standIn;
}

/** Lets another writer create the object just before a request takes effect. */
function winRace(standIn: GcsStandIn, method: string, keyOf: RegExp): void {
  standIn.fault = ({ method: actual, path }) => {
    const key = keyOf.exec(path)?.[1];
    if (actual === method && key !== undefined)
      standIn
        .bucket(PrivateBucket)
        .write(
          decodeURIComponent(key),
          bytes(Buffer.from(Replacement)),
          { fixed: new Map(), custom: new Map() },
          null,
        );
    return undefined;
  };
}

async function issue(): Promise<PresignedUploadResponse> {
  const upload = await CreateUploadUrl(Request);
  cleanup.add(upload.resourceKey);
  cleanup.add(stripStagingPrefix(upload.resourceKey));
  return upload;
}

function put(
  { uploadUrl, headers }: PresignedUploadResponse,
  body: string,
): Promise<Response> {
  return fetch(uploadUrl, { method: "PUT", headers, body });
}

async function read(key: string): Promise<string> {
  return text((await ReadFile(key)).body);
}

async function stagedFile(): Promise<string> {
  const { resourceKey } = await WriteFile(Request, Buffer.from(Original));
  cleanup.add(resourceKey);
  cleanup.add(stripStagingPrefix(resourceKey));
  return resourceKey;
}

void test("a replayed upload URL is refused and keeps the first bytes", async () => {
  const upload = await issue();
  assert.equal((await put(upload, Original)).status, 200);
  assert.equal((await put(upload, Replacement)).status, PreconditionFailed);
  assert.equal(await read(upload.resourceKey), Original);
});

void test("concurrent uploads to one URL have a single winner", async () => {
  const upload = await issue();
  const bodies = ["body0", "body1", "body2", "body3"];
  const answers = await Promise.all(bodies.map((body) => put(upload, body)));
  const winners = bodies.filter((_, index) => answers[index]?.ok);
  assert.equal(winners.length, 1);
  assert.equal(await read(upload.resourceKey), winners[0]);
});

void test("an upload cannot drop or change its precondition", async () => {
  const upload = await issue();
  assert.equal((await put(upload, Original)).status, 200);
  const { "x-goog-if-generation-match": _, ...unconditional } = upload.headers;
  const changed = { ...upload.headers, "x-goog-if-generation-match": "1" };
  for (const headers of [unconditional, changed]) {
    const answer = await put({ ...upload, headers }, Replacement);
    assert.equal(answer.status, Forbidden);
  }
  assert.equal(await read(upload.resourceKey), Original);
});

void test("concurrent server writes to one key have a single winner", async () => {
  const { client, config } = getStorage();
  const key = `overwrite-tests/${randomUUID()}`;
  cleanup.add(key);
  const bodies = ["body0", "body1", "body2", "body3"];
  const results = await Promise.allSettled(
    bodies.map((body) =>
      client.create({ bucket: config.bucket, key }, Buffer.from(body), {}),
    ),
  );
  const winners = bodies.filter(
    (_, index) => results[index]?.status === "fulfilled",
  );
  assert.equal(winners.length, 1);
  for (const result of results)
    assert.ok(
      result.status === "fulfilled" ||
        hasStatus(result.reason, PreconditionFailed),
    );
  assert.equal(await read(key), winners[0]);
});

void test("WriteFile loses a race without overwriting", async (context) => {
  const standIn = requireStandIn(context);
  if (!standIn) return;
  winRace(standIn, "PUT", /^\/private-bucket\/(.+)$/);
  let key = "";
  await assert.rejects(
    WriteFile(Request, Buffer.from(Original)),
    ({ name, message }: Error) => {
      key = message.replace("File conflict: ", "");
      return name === "FileConflictError";
    },
  );
  cleanup.add(key);
  assert.equal(await read(key), Replacement);
});

void test("PromoteFile loses a race without overwriting or removing the source", async (context) => {
  const standIn = requireStandIn(context);
  if (!standIn) return;
  const staged = await stagedFile();
  winRace(standIn, "POST", /\/rewriteTo\/b\/private-bucket\/o\/(.+)$/);
  await assert.rejects(PromoteFile(staged), FileConflictError);
  assert.equal(await read(stripStagingPrefix(staged)), Replacement);
  assert.equal(await read(staged), Original);
});

void test("concurrent promotions of one file publish it once", async () => {
  const staged = await stagedFile();
  const results = await Promise.all(
    Array.from({ length: 4 }, () => PromoteFile(staged)),
  );
  const resourceKey = stripStagingPrefix(staged);
  assert.deepEqual(
    results,
    results.map(() => ({ resourceKey })),
  );
  assert.equal(await read(resourceKey), Original);
  assert.equal(await FileExists(staged), false);
});

void test("a write whose answer is lost succeeds once its object is there", async (context) => {
  const standIn = requireStandIn(context);
  if (!standIn) return;
  const uploads: string[] = [];
  standIn.fault = ({ method, path }) => {
    if (method !== "PUT") return undefined;
    uploads.push(path);
    return uploads.length === 1 ? "lose-answer" : undefined;
  };
  const { resourceKey } = await WriteFile(Request, Buffer.from(Original));
  cleanup.add(resourceKey);
  assert.equal(uploads.length, 2);
  assert.equal(await read(resourceKey), Original);
});

void test("a promotion whose answer is lost is recognised by its origin", async (context) => {
  const standIn = requireStandIn(context);
  if (!standIn) return;
  const staged = await stagedFile();
  let isLost = false;
  standIn.fault = ({ path }) => {
    if (isLost || !path.includes("/rewriteTo/")) return undefined;
    isLost = true;
    return "lose-answer";
  };
  const { resourceKey } = await PromoteFile(staged);
  assert.ok(isLost);
  assert.equal(await read(resourceKey), Original);
  assert.equal(await FileExists(staged), false);
});

void test("a promotion that fails keeps the source and can be retried", async (context) => {
  const standIn = requireStandIn(context);
  if (!standIn) return;
  const staged = await stagedFile();
  standIn.fault = ({ path }) =>
    path.includes("/rewriteTo/") ? Forbidden : undefined;
  await assert.rejects(PromoteFile(staged), /answered 403/);
  assert.equal(await FileExists(staged), true);
  assert.equal(await FileExists(stripStagingPrefix(staged)), false);
  standIn.fault = () => undefined;
  const { resourceKey } = await PromoteFile(staged);
  assert.equal(await read(resourceKey), Original);
});

void test("a promotion that takes several rewrite calls completes", async (context) => {
  const standIn = requireStandIn(context);
  if (!standIn) return;
  const staged = await stagedFile();
  standIn.rewriteCalls = 3;
  const { resourceKey } = await PromoteFile(staged);
  standIn.rewriteCalls = 1;
  assert.equal(await read(resourceKey), Original);
});
