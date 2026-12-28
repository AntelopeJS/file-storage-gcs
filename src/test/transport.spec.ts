import assert from "node:assert/strict";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { after, afterEach, before, test } from "node:test";
import {
  DeleteFile,
  FileExists,
  GetFileMetadata,
  MoveFile,
  PromoteFile,
  ReadFile,
  WriteFile,
} from "@antelopejs/interface-file-storage";

import { construct, destroy } from "../index";
import { openStandIn, PublicBucket } from "./backend";
import { jsonAnswer } from "./gcs/exchange";
import { bytes, type Content, repeated } from "./gcs/objects";

const Mebibyte = 1024 * 1024;
const LargeKey = "large.bin";
const LargeSize = 1024 * Mebibyte;
const MemoryBound = 32 * Mebibyte;
const Attempts = 3;

const RequestTimeoutSeconds = 0.2;

const TotalBoundMilliseconds = 4000;

let backend: Awaited<ReturnType<typeof openStandIn>>;

before(async () => {
  backend = await openStandIn();
  const { default: storage } = backend.config;
  await construct({
    default: { ...storage, requestTimeout: RequestTimeoutSeconds },
  });
});
afterEach(() => {
  backend.standIn.fault = () => undefined;
});
after(async () => {
  destroy();
  await backend.close();
});

function seed(key: string, content: Content, encoding?: string): void {
  backend.standIn.bucket(PublicBucket).write(key, content, {
    fixed: new Map(encoding ? [["contentEncoding", encoding]] : []),
    custom: new Map(),
  });
}

async function rejectsInTime<T>(
  run: () => Promise<T>,
  reason: RegExp,
): Promise<void> {
  const start = performance.now();
  await assert.rejects(run, reason);
  assert.ok(performance.now() - start < TotalBoundMilliseconds);
}

void test("sequential calls share one connection", async () => {
  await FileExists("warm-up");
  const { connections } = backend.standIn;
  for (let index = 0; index < 20; index++) {
    const { resourceKey } = await WriteFile(
      { filename: "a.txt", mimetype: "text/plain", size: 1, staging: true },
      Buffer.from("a"),
    );
    const promoted = await PromoteFile(resourceKey);
    await GetFileMetadata(promoted.resourceKey);
  }
  assert.equal(backend.standIn.connections, connections);
});

void test("a second burst reuses the connections of the first", async () => {
  const burst = () =>
    Promise.all(Array.from({ length: 50 }, () => FileExists("absent")));
  await burst();
  const { connections } = backend.standIn;
  await burst();
  assert.equal(backend.standIn.connections, connections);
});

void test("an API that never answers ends in a bounded time", async () => {
  backend.standIn.fault = () => "hang";
  const seen = backend.standIn.requests.length;
  await rejectsInTime(() => FileExists("slow"), /timed out/);
  assert.equal(backend.standIn.requests.length - seen, Attempts);
});

void test("an API that keeps failing ends in a bounded time", async () => {
  for (const [fault, reason] of [
    [503, /answered 503/],
    ["reset", /socket hang up|ECONNRESET/],
  ] as const) {
    backend.standIn.fault = () => fault;
    const seen = backend.standIn.requests.length;
    await rejectsInTime(() => FileExists("failing"), reason);
    assert.equal(backend.standIn.requests.length - seen, Attempts);
  }
});

void test("a refusal is not retried", async () => {
  backend.standIn.fault = () => 403;
  const seen = backend.standIn.requests.length;
  await assert.rejects(FileExists("forbidden"), /answered 403/);
  assert.equal(backend.standIn.requests.length - seen, 1);
});

void test("a missing bucket is an error, not a missing file", async () => {
  const message = "The specified bucket does not exist.";
  const errors = [{ message, domain: "global", reason: "notFound" }];
  const text = JSON.stringify({ error: { code: 404, message, errors } });
  backend.standIn.fault = ({ path, parameters }) => {
    if (path === "/token") return undefined;
    return parameters.get("alt") === "media"
      ? { status: 404, headers: { "Content-Type": "text/html" }, text: message }
      : jsonAnswer(text, 404);
  };
  for (const call of [
    () => FileExists("a.txt"),
    () => ReadFile("a.txt"),
    () => GetFileMetadata("a.txt"),
    () => DeleteFile("a.txt"),
    () => MoveFile("a.txt", "b.txt"),
    () => PromoteFile("__staging__/a.txt"),
  ])
    await assert.rejects(call, /answered 404: .*bucket does not exist/s);
});

void test("a call recovers from a passing failure", async () => {
  seed("flaky.txt", bytes(Buffer.from("content")));
  const faults = [503, "reset"] as const;
  let call = 0;
  backend.standIn.fault = () => faults[call++];
  assert.equal(await FileExists("flaky.txt"), true);
});

void test("a large file streams with bounded memory", async () => {
  const { standIn } = backend;
  seed(LargeKey, repeated(Buffer.alloc(64 * 1024, 7), LargeSize / 65_536));
  const { body, size } = await ReadFile(LargeKey);
  assert.equal(size, LargeSize);

  await delay(100);
  const sentWhileUnread = standIn.streamedBytes;
  assert.ok(sentWhileUnread < MemoryBound, `${sentWhileUnread} bytes sent`);

  const before = process.memoryUsage().arrayBuffers;
  let highest = 0;
  let received = 0;
  for await (const chunk of body) {
    assert.ok(chunk instanceof Buffer);
    received += chunk.byteLength;
    highest = Math.max(highest, process.memoryUsage().arrayBuffers - before);
  }
  assert.equal(received, LargeSize);
  assert.ok(highest < 8 * MemoryBound, `${highest} bytes held`);
});

void test("promoting a large file moves no byte through the module", async () => {
  const { standIn } = backend;
  const staged = `__staging__/${LargeKey}.promoted`;
  seed(staged, repeated(Buffer.alloc(65_536, 7), LargeSize / 65_536));
  const sent = standIn.streamedBytes;
  const { resourceKey } = await PromoteFile(staged);
  assert.equal(standIn.streamedBytes, sent);
  assert.equal((await GetFileMetadata(resourceKey)).size, LargeSize);
});

void test("a body that stops arriving fails instead of hanging", async () => {
  seed("stalled.bin", repeated(Buffer.alloc(1024), 10));
  backend.standIn.fault = () => "stall";
  const { body } = await ReadFile("stalled.bin");
  await rejectsInTime(async () => {
    for await (const chunk of body) assert.ok(chunk);
  }, /timed out/);
});

void test("a reader slower than the timeout still gets the whole file", async () => {
  seed("slowly-read.bin", repeated(Buffer.alloc(65_536), 64));
  const { body } = await ReadFile("slowly-read.bin");
  await delay(RequestTimeoutSeconds * 1000 * 4);
  let received = 0;
  body.on("data", (chunk: Buffer) => {
    received += chunk.byteLength;
  });
  await once(body, "end");
  assert.equal(received, 64 * 65_536);
});

void test("an empty file can be read long after it was opened", async () => {
  seed("empty.txt", bytes(Buffer.alloc(0)));
  const { body, size } = await ReadFile("empty.txt");
  await delay(RequestTimeoutSeconds * 1000 * 4);
  assert.equal(await text(body), "");
  assert.equal(size, 0);
});

void test("a compressed file is read as stored", async () => {
  const stored = Buffer.from("not really gzip");
  seed("stored.gz", bytes(stored), "gzip");
  const { body, size } = await ReadFile("stored.gz");
  const chunks: Buffer[] = [];
  for await (const chunk of body) {
    assert.ok(chunk instanceof Buffer);
    chunks.push(chunk);
  }
  assert.deepEqual(Buffer.concat(chunks), stored);
  assert.equal(size, stored.byteLength);
});
