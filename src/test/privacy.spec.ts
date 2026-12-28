import assert from "node:assert/strict";
import { text } from "node:stream/consumers";
import { after, before, test } from "node:test";
import {
  CreateReadUrl,
  CreateUploadUrl,
  DeleteFile,
  FileExists,
  MoveFile,
  PromoteFile,
  ReadFile,
  WriteFile,
} from "@antelopejs/interface-file-storage";

import { construct, destroy, getStorage } from "../index";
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
const { visibility: _visibility, ...DefaultRequest } = Request;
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

for (const [name, request] of [
  ["a private file", Request],
  ["a file private by default", DefaultRequest],
] as const)
  void test(`${name} is unreadable without a signature, staged and promoted`, async () => {
    const staged = await WriteFile(request, Buffer.from(Body));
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

void test("a storage with one bucket takes files private by default only while it stays private", async (context) => {
  const {
    attachmentPrivateBucket: _,
    publicUrl: _publicUrl,
    ...storage
  } = backend.config.default;
  context.after(() => construct(backend.config));
  destroy();
  await construct({
    default: storage,
    storages: { [PrivateStorage]: { ...storage, bucket: PrivateBucket } },
  });
  const refusal = /'public-bucket' must enforce public access prevention/;
  await assert.rejects(CreateUploadUrl(DefaultRequest), refusal);
  await assert.rejects(WriteFile(DefaultRequest, Buffer.from(Body)), refusal);
  const { resourceKey } = await WriteFile(
    DefaultRequest,
    Buffer.from(Body),
    undefined,
    PrivateStorage,
  );
  assert.equal(await FileExists(resourceKey, PrivateStorage), true);
});

void test("a path cannot change the visibility of a file", async (context) => {
  const { attachmentPrivateBucket: _, ...storage } = backend.config.default;
  const { origin } = backend.standIn;
  const publicUrl = `${origin}/${PrivateBucket}`;
  context.after(() => construct(backend.config));
  destroy();
  await construct({
    default: { ...storage, publicUrl, bucket: PrivateBucket },
    storages: { ...backend.config.storages },
  });
  const refusal = /names a visibility other than '(?:private|public)'/;
  for (const [visibility, name] of [
    ["public", undefined],
    ["private", PublicStorage],
  ] as const)
    for (const path of [
      `__visibility__/${visibility}`,
      `/__visibility__/${visibility}/a/`,
    ]) {
      const request = { ...DefaultRequest, path };
      await assert.rejects(CreateUploadUrl(request, undefined, name), refusal);
      await assert.rejects(
        WriteFile(request, Buffer.from(Body), undefined, name),
        refusal,
      );
    }
  const { resourceKey } = await WriteFile(
    { ...Request, path: "__visibility__/public" },
    Buffer.from(Body),
    undefined,
    PublicStorage,
  );
  const read = await CreateReadUrl(resourceKey, undefined, PublicStorage);
  assert.ok(read.expiresAt);
});

void test("files stored in the main bucket stay usable when it can become public", async (context) => {
  const { attachmentPrivateBucket: _, ...oneBucket } = backend.config.default;
  context.after(() => construct(backend.config));
  for (const storage of [backend.config.default, oneBucket]) {
    destroy();
    await construct({ default: storage });
    const stored = { bucket: PublicBucket, key: "__staging__/reports/q1.txt" };
    await getStorage().client.create(stored, Buffer.from(Body), {});
    const { resourceKey } = await PromoteFile(stored.key);
    const { url, expiresAt } = await CreateReadUrl(resourceKey);
    assert.ok(expiresAt);
    assert.equal(await (await fetch(url)).text(), Body);
    assert.equal(await text((await ReadFile(resourceKey)).body), Body);
    await DeleteFile(resourceKey);
    assert.equal(await FileExists(resourceKey), false);
  }
});

void test("a move across buckets is refused, unless there is nothing to move", async () => {
  const { resourceKey } = await WriteFile(Request, Buffer.from(Body));
  await assert.rejects(
    MoveFile(resourceKey, "public.txt"),
    /across visibility boundaries/,
  );
  assert.equal(await FileExists(resourceKey), true);
  await DeleteFile(resourceKey);
  await MoveFile(resourceKey, "public.txt");
  await MoveFile("absent.txt", resourceKey);
  assert.equal(await FileExists(resourceKey), false);
  assert.equal(await FileExists("public.txt"), false);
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
