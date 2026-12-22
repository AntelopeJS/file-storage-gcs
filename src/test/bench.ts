import assert from "node:assert/strict";
import { type ChildProcess, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpus } from "node:os";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Storage } from "@google-cloud/storage";
import { OAuth2Client } from "google-auth-library";

import { CreateOnlyHeaders, GcsClient } from "../client";
import { type Credentials, serviceAccountCredentials } from "../credentials";
import { HttpClient } from "../http";
import { JsonObject } from "../json";
import { encodeKey, encodeSegment } from "../signed-url";
import { bytes, repeated, StandInBucket } from "./gcs/objects";
import { GcsStandIn } from "./gcs/stand-in";

const Rounds = 7;
const Bucket = "bench";
const SmallKey = "small.bin";
const LargeKey = "large.bin";
const Upload = Buffer.alloc(64 * 1024, 7);
const LargeSize = 256 * 1024 * 1024;
const Timeout = 30;
const RoundTrip = 20;
const SocketCap = 50;
const MicrosecondsPerMillisecond = 1000;

interface Candidate {
  find: (key: string) => Promise<void>;
  create: (key: string) => Promise<void>;
  read: (key: string) => Promise<Readable>;
}

interface Sample {
  /** Operations per second. */
  rate: number;
  /** Milliseconds of processor time this process spent per operation. */
  clientCpu: number;
  /** Share of one core the stand-in used; near 1, it is the limit. */
  serverLoad: number;
  connections: number;
  /** Milliseconds each operation took, sorted. */
  latencies: number[];
}

/** The stand-in in its own process, so it takes no time from the client. */
class Server {
  private constructor(
    private readonly child: ChildProcess,
    readonly origin: string,
    readonly email: string,
    readonly privateKey: string,
  ) {}

  static async start(latency: number): Promise<Server> {
    const child = fork(__filename, ["serve", String(latency)]);
    const hello = await answerOf(child);
    return new Server(
      child,
      hello.requiredString("origin"),
      hello.requiredString("email"),
      hello.requiredString("privateKey"),
    );
  }

  /** Counts since the last call, which also drops the uploaded objects. */
  async collect() {
    const answer = answerOf(this.child);
    this.child.send("collect");
    const counts = await answer;
    return {
      requests: counts.number("requests") ?? 0,
      connections: counts.number("connections") ?? 0,
      created: counts.number("created") ?? 0,
      cpu: counts.number("cpu") ?? 0,
    };
  }

  stop(): void {
    this.child.kill();
  }
}

function answerOf(child: ChildProcess): Promise<JsonObject> {
  return new Promise((resolve) => {
    child.once("message", (message) =>
      resolve(JsonObject.parse(JSON.stringify(message))),
    );
  });
}

function cpuMilliseconds(): number {
  const { user, system } = process.cpuUsage();
  return (user + system) / MicrosecondsPerMillisecond;
}

async function serve(latency: number): Promise<void> {
  const standIn = await GcsStandIn.start({ latency });
  const bucket = new StandInBucket({});
  standIn.buckets.set(Bucket, bucket);
  const properties = { fixed: new Map<string, string>(), custom: new Map() };
  bucket.write(SmallKey, bytes(Upload), properties);
  bucket.write(LargeKey, repeated(Upload, LargeSize / 65_536), properties);
  const kept = new Set(bucket.objects.keys());
  let connections = 0;
  let cpu = 0;
  process.on("message", () => {
    const created = bucket.objects.size - kept.size;
    process.send?.({
      requests: standIn.requests.length,
      connections: standIn.connections - connections,
      created,
      cpu: cpuMilliseconds() - cpu,
    });
    for (const key of bucket.objects.keys())
      if (!kept.has(key)) bucket.objects.delete(key);
    standIn.requests.length = 0;
    connections = standIn.connections;
    cpu = cpuMilliseconds();
  });
  process.send?.({
    origin: standIn.origin,
    email: standIn.identity.keyAccount.email,
    privateKey: standIn.identity.privateKeyPem,
  });
}

function moduleClient(
  origin: string,
  credentials: Credentials,
  http: HttpClient,
): Candidate {
  const client = new GcsClient(origin, credentials, http);
  return {
    find: async (key) => {
      assert.ok(await client.find({ bucket: Bucket, key }));
    },
    create: (key) =>
      client.create({ bucket: Bucket, key }, Upload, {
        "Content-Type": "application/octet-stream",
      }),
    read: async (key) => {
      const body = await client.read({ bucket: Bucket, key });
      assert.ok(body);
      return body;
    },
  };
}

/** The requests of the module, sent with the `fetch` of Node.js. */
function fetchClient(origin: string, credentials: Credentials): Candidate {
  const send = async (
    path: string,
    headers: Record<string, string> = {},
    upload: Pick<RequestInit, "method" | "body"> = {},
  ) => {
    const answer = await fetch(`${origin}${path}`, {
      ...upload,
      headers: { ...headers, ...(await credentials.authorization()) },
      signal: AbortSignal.timeout(Timeout * 1000),
    });
    assert.ok(answer.ok);
    return answer;
  };
  const resource = (key: string) =>
    `/storage/v1/b/${Bucket}/o/${encodeSegment(key)}`;
  return {
    find: async (key) => {
      const answer = await send(resource(key));
      JsonObject.parse(await answer.text()).requiredString("size");
    },
    create: async (key) => {
      const answer = await send(
        `/${Bucket}/${encodeKey(key)}`,
        { "Content-Type": "application/octet-stream", ...CreateOnlyHeaders },
        { method: "PUT", body: Upload },
      );
      await answer.text();
    },
    read: async (key) => {
      const { body } = await send(`${resource(key)}?alt=media`);
      assert.ok(body);
      return Readable.from(body);
    },
  };
}

/** Google's client, without the resumable session and checksum it may skip. */
function officialClient(origin: string, token: string): Candidate {
  const authClient = new OAuth2Client();
  authClient.setCredentials({
    access_token: token,
    expiry_date: Date.now() + 3_600_000,
  });
  const bucket = new Storage({
    apiEndpoint: origin,
    useAuthWithCustomEndpoint: true,
    projectId: "stand-in",
    authClient,
  }).bucket(Bucket);
  return {
    find: async (key) => {
      const [{ size }] = await bucket.file(key).getMetadata();
      assert.equal(Number(size), Upload.byteLength);
    },
    create: (key) =>
      bucket.file(key).save(Upload, {
        resumable: false,
        validation: false,
        contentType: "application/octet-stream",
        preconditionOpts: { ifGenerationMatch: 0 },
      }),
    read: (key) =>
      Promise.resolve(bucket.file(key).createReadStream({ validation: false })),
  };
}

/** Opens a connection for each request and closes it after the answer. */
function withoutReuse(origin: string, credentials: Credentials): Candidate {
  const alone =
    (pick: (candidate: Candidate) => (key: string) => Promise<void>) =>
    async (key: string) => {
      const http = new HttpClient(Timeout);
      try {
        return await pick(moduleClient(origin, credentials, http))(key);
      } finally {
        http.destroy();
      }
    };
  return {
    find: alone(({ find }) => find),
    create: alone(({ create }) => create),
    read: () => Promise.reject(new Error("Not measured")),
  };
}

/** Lets at most `limit` calls run at once, as a cap on sockets would. */
function capped(candidate: Candidate, limit: number): Candidate {
  let free = limit;
  const waiting: (() => void)[] = [];
  return {
    ...candidate,
    find: async (key) => {
      if (free > 0) free--;
      else await new Promise<void>((resolve) => waiting.push(resolve));
      try {
        return await candidate.find(key);
      } finally {
        const next = waiting.shift();
        if (next) next();
        else free++;
      }
    },
  };
}

async function measure(
  server: Server,
  run: () => Promise<void>,
  operations: number,
  callers: number,
): Promise<Sample & { created: number; requests: number }> {
  await server.collect();
  const latencies: number[] = [];
  let left = operations;
  const cpu = cpuMilliseconds();
  const start = performance.now();
  await Promise.all(
    Array.from({ length: callers }, async () => {
      while (left-- > 0) {
        const begin = performance.now();
        await run();
        latencies.push(performance.now() - begin);
      }
    }),
  );
  const elapsed = performance.now() - start;
  const clientCpu = (cpuMilliseconds() - cpu) / operations;
  const counts = await server.collect();
  assert.equal(latencies.length, operations);
  assert.equal(counts.requests, operations, "one request per operation");
  return {
    ...counts,
    rate: (operations * 1000) / elapsed,
    clientCpu,
    serverLoad: counts.cpu / elapsed,
    latencies: latencies.sort((a, b) => a - b),
  };
}

async function drain(candidate: Candidate): Promise<void> {
  let received = 0;
  await pipeline(
    await candidate.read(LargeKey),
    new Writable({
      write(chunk: Uint8Array, _encoding, done) {
        received += chunk.byteLength;
        done();
      },
    }),
  );
  assert.equal(received, LargeSize);
}

/** Runs the sides in turn, drops a first round, and keeps every sample. */
async function alternate(
  sides: ReadonlyMap<string, () => Promise<Sample>>,
): Promise<Map<string, Sample[]>> {
  const samples = new Map<string, Sample[]>(
    [...sides.keys()].map((name) => [name, []]),
  );
  for (let round = 0; round <= Rounds; round++)
    for (const [name, run] of sides) {
      const sample = await run();
      if (round > 0) samples.get(name)?.push(sample);
    }
  return samples;
}

function quantile(sorted: readonly number[], share: number): number {
  return sorted[Math.floor((sorted.length - 1) * share)] ?? NaN;
}

function spread(
  samples: readonly Sample[],
  pick: (sample: Sample) => number,
  digits = 0,
): string {
  const values = samples.map(pick).sort((a, b) => a - b);
  const [median, low, high] = [0.5, 0, 1].map((share) =>
    quantile(values, share).toFixed(digits),
  );
  return `${median} (${low} to ${high})`;
}

function print(title: string, header: string[], rows: string[][]): void {
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  process.stdout.write(
    [
      `\n### ${title}\n`,
      line(header),
      line(header.map(() => "---")),
      ...rows.map(line),
      "",
    ].join("\n"),
  );
}

async function compareClients(
  server: Server,
  candidates: ReadonlyMap<string, Candidate>,
): Promise<void> {
  const rows: string[][] = [];
  for (const [operation, count, callers] of [
    ["metadata", 3000, 50],
    ["upload of 64 KiB", 1500, 50],
    ["download of 256 MiB", 2, 1],
  ] as const) {
    const sides = new Map(
      [...candidates].map(([name, candidate]) => [
        name,
        async () => {
          const run = {
            metadata: () => candidate.find(SmallKey),
            "upload of 64 KiB": () => candidate.create(randomUUID()),
            "download of 256 MiB": () => drain(candidate),
          }[operation];
          const sample = await measure(server, run, count, callers);
          if (operation === "upload of 64 KiB")
            assert.equal(sample.created, count);
          return sample;
        },
      ]),
    );
    for (const [name, samples] of await alternate(sides))
      rows.push([
        operation,
        name,
        spread(samples, ({ clientCpu }) => clientCpu, 3),
        spread(samples, ({ rate }) => rate, count < 10 ? 1 : 0),
        spread(samples, ({ serverLoad }) => serverLoad, 2),
        spread(samples, ({ connections }) => connections),
      ]);
  }
  print(
    "Client",
    [
      "Operation",
      "Client",
      "Client CPU, ms per operation",
      "Operations per second",
      "Stand-in load, cores",
      "New connections",
    ],
    rows,
  );
}

async function compareReuse(
  server: Server,
  sides: ReadonlyMap<string, Candidate>,
): Promise<void> {
  const rows: string[][] = [];
  for (const callers of [1, 50]) {
    const runs = new Map(
      [...sides].map(([name, { find }]) => [
        name,
        () => measure(server, () => find(SmallKey), 2000, callers),
      ]),
    );
    for (const [name, samples] of await alternate(runs))
      rows.push([
        String(callers),
        name,
        spread(samples, ({ latencies }) => quantile(latencies, 0.5), 2),
        spread(samples, ({ clientCpu }) => clientCpu, 3),
        spread(samples, ({ connections }) => connections),
      ]);
  }
  print(
    "Connection reuse",
    [
      "Callers",
      "Connections",
      "p50, ms",
      "Client CPU, ms per operation",
      "New connections",
    ],
    rows,
  );
}

async function compareConcurrency(
  server: Server,
  candidate: Candidate,
): Promise<void> {
  const rows: string[][] = [];
  for (const callers of [10, 50, 200, 1000]) {
    const runs = new Map(
      [
        ["none", candidate] as const,
        [String(SocketCap), capped(candidate, SocketCap)] as const,
      ].map(([name, { find }]) => [
        name,
        () => measure(server, () => find(SmallKey), callers * 5, callers),
      ]),
    );
    for (const [name, samples] of await alternate(runs))
      rows.push([
        String(callers),
        name,
        spread(samples, ({ latencies }) => quantile(latencies, 0.5)),
        spread(samples, ({ latencies }) => quantile(latencies, 0.99)),
        spread(samples, ({ rate }) => rate),
      ]);
  }
  print(
    `Concurrency, with ${RoundTrip} ms before each answer`,
    ["Callers", "Cap", "p50, ms", "p99, ms", "Operations per second"],
    rows,
  );
}

async function main(): Promise<void> {
  const [near, far] = await Promise.all([
    Server.start(0),
    Server.start(RoundTrip),
  ]);
  const http = new HttpClient(Timeout);
  const open = (server: Server) =>
    serviceAccountCredentials(
      {
        clientEmail: server.email,
        privateKey: server.privateKey,
        tokenUri: `${server.origin}/token`,
      },
      http,
    );
  const [nearAccess, farAccess] = [open(near), open(far)];
  const { Authorization = "" } = await nearAccess.authorization();
  await farAccess.authorization();
  process.stdout.write(
    `Node.js ${process.version}, ${cpus().length} cores, ${Rounds} alternating runs a side: median (lowest to highest)\n`,
  );
  const own = moduleClient(near.origin, nearAccess, http);
  await compareClients(
    near,
    new Map([
      ["`node:http`, the module", own],
      ["`fetch`", fetchClient(near.origin, nearAccess)],
      [
        "`@google-cloud/storage`",
        officialClient(near.origin, Authorization.replace("Bearer ", "")),
      ],
    ]),
  );
  await compareReuse(
    near,
    new Map([
      ["reused, the module", own],
      ["one per request", withoutReuse(near.origin, nearAccess)],
    ]),
  );
  await compareConcurrency(far, moduleClient(far.origin, farAccess, http));
  http.destroy();
  near.stop();
  far.stop();
}

const [mode, latency] = process.argv.slice(2);
void (mode === "serve" ? serve(Number(latency)) : main());
