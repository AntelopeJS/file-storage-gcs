import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  CreateReadUrl,
  CreateUploadUrl,
  PromoteFile,
  WriteFile,
} from "@antelopejs/interface-file-storage";

import { construct, destroy } from "../index";
import {
  openStandIn,
  PrivateBucket,
  PrivateStorage,
  PublicBucket,
  PublicStorage,
} from "./backend";

const Body = "confidential";
const Request = {
  filename: "contract.txt",
  mimetype: "text/plain",
  size: Body.length,
  visibility: "private",
  staging: true,
} as const;
const Refusals = [401, 403];

let backend: Awaited<ReturnType<typeof openStandIn>>;

before(async () => {
  backend = await openStandIn();
  await construct(backend.config);
});
after(async () => {
  destroy();
  await backend.close();
});

async function statusOf(url: string | URL): Promise<number> {
  const answer = await fetch(url);
  await answer.body?.cancel();
  return answer.status;
}

void test("a private file is unreadable without a signature, staged and promoted", async () => {
  const staged = await WriteFile(Request, Buffer.from(Body));
  const { url: stagedUrl } = await CreateReadUrl(staged.resourceKey);
  assert.equal(await (await fetch(stagedUrl)).text(), Body);
  const { resourceKey } = await PromoteFile(staged.resourceKey);
  const { url, expiresAt } = await CreateReadUrl(resourceKey);
  assert.ok(expiresAt);
  assert.equal(await (await fetch(url)).text(), Body);

  const unsigned = new URL(url);
  unsigned.search = "";
  assert.ok(unsigned.pathname.startsWith(`/${PrivateBucket}/`));
  assert.ok(Refusals.includes(await statusOf(unsigned)));
  const forged = url.replace(/.$/, (last) => (last === "0" ? "1" : "0"));
  assert.ok(Refusals.includes(await statusOf(forged)));
});

void test("a read URL opens neither another file nor a write", async () => {
  const first = await WriteFile(Request, Buffer.from(Body));
  const second = await WriteFile(Request, Buffer.from(Body));
  const { url } = await CreateReadUrl(first.resourceKey);
  assert.ok(
    Refusals.includes(
      await statusOf(url.replace(first.resourceKey, second.resourceKey)),
    ),
  );
  const write = await fetch(url, { method: "PUT", body: Body });
  assert.ok(Refusals.includes(write.status));
});

void test("a read URL stops working once expired", async (context) => {
  const { resourceKey } = await WriteFile(Request, Buffer.from(Body));
  const { url } = await CreateReadUrl(resourceKey, 60);
  assert.equal(await statusOf(url), 200);
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() + 61_000 });
  assert.equal(await statusOf(url), 400);
});

void test("private files are refused in a bucket that can become public", async (context) => {
  const { default: storage } = backend.config;
  context.after(() => construct(backend.config));
  destroy();
  await construct({
    default: { ...storage, attachmentPrivateBucket: PublicBucket },
  });
  await assert.rejects(
    CreateUploadUrl(Request),
    /'public-bucket' must enforce public access prevention/,
  );
  await assert.rejects(
    WriteFile(Request, Buffer.from(Body)),
    /must enforce public access prevention/,
  );
});

void test("a private upload is refused without a private bucket", async (context) => {
  const { attachmentPrivateBucket: _, ...storage } = backend.config.default;
  context.after(() => construct(backend.config));
  destroy();
  await construct({ default: storage });
  await assert.rejects(
    CreateUploadUrl(Request),
    /attachmentPrivateBucket is required/,
  );
});

void test("named storages use their own bucket and visibility", async () => {
  const { visibility: _, ...request } = Request;
  const upload = await CreateUploadUrl(request, undefined, PrivateStorage);
  assert.ok(
    new URL(upload.uploadUrl).pathname.startsWith(`/${PrivateBucket}/`),
  );
  const publicRead = await CreateReadUrl("a b/ü.svg", undefined, PublicStorage);
  assert.equal(
    publicRead.url,
    `${backend.standIn.origin}/${PublicBucket}/a%20b/%C3%BC.svg`,
  );
  assert.equal(publicRead.expiresAt, undefined);
  for (const storage of ["missing", "constructor", "__proto__", "default"])
    await assert.rejects(CreateReadUrl("a.svg", undefined, storage), {
      message: `Storage '${storage}' not found in configuration`,
    });
});
