import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { buffer } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";

import { JsonObject } from "../../json";
import {
  type Answer,
  header,
  jsonAnswer,
  jsonRefusal,
  type Received,
  Refusal,
  sendAnswer,
  xmlRefusal,
} from "./exchange";
import { Identity } from "./identity";
import {
  bytes,
  type LiveObject,
  objectResource,
  type Properties,
  StandInBucket,
  toProperties,
} from "./objects";
import { checkSignature, isSigned } from "./signature";

const Host = "127.0.0.1";
const MetadataPrefix = "x-goog-meta-";
const BucketRoute = /^\/storage\/v1\/b\/(?<bucket>[^/]+)$/;
const ObjectRoute = /^\/storage\/v1\/b\/(?<bucket>[^/]+)\/o\/(?<key>[^/]+)$/;
const RewriteRoute =
  /^\/storage\/v1\/b\/(?<bucket>[^/]+)\/o\/(?<key>[^/]+)\/rewriteTo\/b\/(?<target>[^/]+)\/o\/(?<destination>[^/]+)$/;
const InsertRoute = /^\/upload\/storage\/v1\/b\/(?<bucket>[^/]+)\/o$/;
const XmlRoute = /^\/(?<bucket>[^/]+)\/(?<key>.+)$/;

/**
 * What goes wrong with a request, to test the module against it. `hang` never
 * answers. `reset` closes the connection before the request takes effect, and
 * `lose-answer` after it did. `stall` stops in the middle of the body. A number
 * refuses with that status.
 */
export type Fault = "hang" | "reset" | "lose-answer" | "stall" | number;

export interface StandInOptions {
  /** Milliseconds before each answer, as a network round trip would take. */
  latency?: number;
}

function routed(route: RegExp, path: string): Map<string, string> | undefined {
  const groups = route.exec(path)?.groups;
  return (
    groups &&
    new Map(
      Object.entries(groups).map(([name, value]) => [
        name,
        decodeURIComponent(value),
      ]),
    )
  );
}

const FixedHeaders = new Map([
  ["cacheControl", "cache-control"],
  ["contentDisposition", "content-disposition"],
  ["contentEncoding", "content-encoding"],
  ["contentLanguage", "content-language"],
  ["contentType", "content-type"],
]);

function streamed({ generation, content, properties }: LiveObject): Answer {
  const size = String(content.size);
  const headers = new Map([
    ["content-length", size],
    ["x-goog-stored-content-length", size],
    ["x-goog-generation", generation],
  ]);
  for (const [name, value] of properties.fixed)
    headers.set(FixedHeaders.get(name) ?? name, value);
  for (const [name, value] of properties.custom)
    headers.set(`${MetadataPrefix}${name}`, value);
  return {
    status: 200,
    headers: Object.fromEntries(headers),
    chunks: content.chunks(),
  };
}

function uploadedProperties(request: Received): Properties {
  const { headers } = request.message;
  return {
    fixed: new Map(
      [...FixedHeaders].flatMap(([property, name]) => {
        const value = header(request, name);
        return value === undefined ? [] : [[property, value]];
      }),
    ),
    custom: new Map(
      Object.keys(headers)
        .filter((name) => name.startsWith(MetadataPrefix))
        .map((name) => [
          name.slice(MetadataPrefix.length),
          header(request, name) ?? "",
        ]),
    ),
  };
}

/** @see https://cloud.google.com/storage/docs/xml-api/reference-headers#xgoogcontentlengthrange */
function checkContentLength(request: Received): void {
  const range = header(request, "x-goog-content-length-range");
  if (range === undefined) return;
  const [minimum = 0, maximum = 0] = range.split(",").map(Number);
  const { byteLength } = request.body;
  if (byteLength < minimum || byteLength > maximum)
    throw new Refusal(400, "InvalidArgument");
}

/**
 * A local Cloud Storage with the IAM, OAuth and metadata endpoints the module
 * calls. Each behaviour links the page of Google's documentation it follows.
 * It is not a proof of what a real bucket does.
 *
 * `If-None-Match` on a write is ignored, because Google documents that header
 * for reads only.
 *
 * @see https://cloud.google.com/storage/docs/xml-api/reference-headers#ifnonematch
 */
export class GcsStandIn {
  readonly identity = new Identity();
  readonly buckets = new Map<string, StandInBucket>();
  /** `<method> <path>` of each request, in order of arrival. */
  readonly requests: string[] = [];
  /** Connections accepted since the start. */
  connections = 0;
  /** Bytes of streamed content handed to the network so far. */
  sentBytes = 0;
  /**
   * Calls a rewrite needs, above 1 as when the storage class changes.
   *
   * @see https://cloud.google.com/storage/docs/json_api/v1/objects/rewrite
   */
  rewriteCalls = 1;
  /** Chooses a fault for a request, after it arrived and before it is handled. */
  fault: (request: Received) => Fault | undefined = () => undefined;
  origin = "";
  readonly #latency: number;
  readonly #server = createServer((message, response) => {
    this.#handle(message, response).catch(() => response.destroy());
  });

  private constructor({ latency = 0 }: StandInOptions) {
    this.#latency = latency;
    this.#server.on("connection", () => this.connections++);
  }

  static async start(options: StandInOptions = {}): Promise<GcsStandIn> {
    const standIn = new GcsStandIn(options);
    standIn.#server.listen(0, Host);
    await once(standIn.#server, "listening");
    standIn.origin = `http://${Host}:${portOf(standIn.#server.address())}`;
    return standIn;
  }

  async close(): Promise<void> {
    this.#server.closeAllConnections();
    this.#server.close();
    await once(this.#server, "close");
  }

  bucket(name: string | undefined): StandInBucket {
    const bucket = this.buckets.get(name ?? "");
    if (!bucket) throw new Refusal(404, "notFound");
    return bucket;
  }

  async #handle(
    message: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const [path = "", query = ""] = (message.url ?? "").split("?");
    const request: Received = {
      method: message.method ?? "",
      path,
      query,
      parameters: new URLSearchParams(query),
      message,
      body: await buffer(message),
    };
    this.requests.push(`${request.method} ${path}`);
    if (this.#latency > 0) await delay(this.#latency);
    const fault = this.fault(request);
    if (fault === "hang") return;
    if (fault === "reset") return void response.destroy();
    const answer = this.#answer(request, fault);
    if (fault === "lose-answer") return void response.destroy();
    const isStalled = fault === "stall";
    await sendAnswer(
      response,
      isStalled ? firstChunk(answer) : answer,
      (sent) => {
        this.sentBytes += sent;
      },
      isStalled,
    );
  }

  #answer(request: Received, fault: Fault | undefined): Answer {
    const isXml =
      !/^\/(?:storage|upload|v1|token|computeMetadata)(?:\/|$)/.test(
        request.path,
      );
    try {
      if (Number.isInteger(fault))
        throw new Refusal(Number(fault), "backendError");
      return (
        this.identity.answer(request) ??
        (isXml ? this.#xml(request) : this.#json(request))
      );
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return isXml ? xmlRefusal(error) : jsonRefusal(error);
    }
  }

  /** @see https://cloud.google.com/storage/docs/xml-api/overview */
  #xml(request: Received): Answer {
    const route = routed(XmlRoute, request.path);
    const bucket = this.bucket(route?.get("bucket"));
    const key = route?.get("key") ?? "";
    if (isSigned(request)) checkSignature(request, this.identity.publicKeys);
    else if (request.method !== "GET" || !bucket.isPublic)
      this.identity.checkToken(request);
    if (request.method === "GET") return streamed(bucket.read(key));
    if (request.method !== "PUT") throw new Refusal(405, "MethodNotAllowed");
    checkContentLength(request);
    const live = bucket.write(
      key,
      bytes(request.body),
      uploadedProperties(request),
      header(request, "x-goog-if-generation-match"),
    );
    return { status: 200, headers: { "x-goog-generation": live.generation } };
  }

  /** @see https://cloud.google.com/storage/docs/json_api/v1 */
  #json(request: Received): Answer {
    this.identity.checkToken(request);
    const { method, path, parameters, body } = request;
    const rewrite = routed(RewriteRoute, path);
    if (rewrite && method === "POST") {
      const call = Number(parameters.get("rewriteToken") ?? 1);
      if (call < this.rewriteCalls)
        return jsonAnswer(
          JSON.stringify({ done: false, rewriteToken: String(call + 1) }),
        );
      const destination = rewrite.get("destination") ?? "";
      const live = this.bucket(rewrite.get("bucket")).rewrite(
        rewrite.get("key") ?? "",
        destination,
        body.length > 0
          ? toProperties(JsonObject.parse(body.toString()))
          : undefined,
        parameters,
      );
      return jsonAnswer(
        JSON.stringify({
          kind: "storage#rewriteResponse",
          totalBytesRewritten: String(live.content.size),
          objectSize: String(live.content.size),
          done: true,
          resource: objectResource(destination, live),
        }),
      );
    }
    const insert = routed(InsertRoute, path);
    if (insert && method === "POST")
      return this.#insert(this.bucket(insert.get("bucket")), request);
    const object = routed(ObjectRoute, path);
    if (object) {
      const bucket = this.bucket(object.get("bucket"));
      const key = object.get("key") ?? "";
      if (method === "DELETE") {
        bucket.remove(key);
        return { status: 204 };
      }
      const live = bucket.read(key);
      return parameters.get("alt") === "media"
        ? streamed(live)
        : jsonAnswer(JSON.stringify(objectResource(key, live)));
    }
    const bucket = this.bucket(routed(BucketRoute, path)?.get("bucket"));
    if (method === "PATCH") {
      const patch = JsonObject.parse(body.toString());
      bucket.patch(
        patch.object("lifecycle"),
        parameters.get("ifMetagenerationMatch"),
      );
    }
    return jsonAnswer(JSON.stringify(bucket.resource));
  }

  /**
   * The multipart upload of the JSON API, which the official client sends.
   *
   * @see https://cloud.google.com/storage/docs/uploading-objects#rest-upload-objects
   */
  #insert(bucket: StandInBucket, request: Received): Answer {
    const { body, parameters } = request;
    const boundary = /boundary="?([^";]+)/.exec(
      header(request, "content-type") ?? "",
    )?.[1];
    const separator = "\r\n\r\n";
    const metadataStart = body.indexOf(separator) + separator.length;
    const metadataEnd = body.indexOf(`\r\n--${boundary}`, metadataStart);
    const dataStart = body.indexOf(separator, metadataEnd) + separator.length;
    const dataEnd = body.lastIndexOf(`\r\n--${boundary}--`);
    const properties = toProperties(
      JsonObject.parse(body.subarray(metadataStart, metadataEnd).toString()),
    );
    const key = parameters.get("name") ?? "";
    const live = bucket.write(
      key,
      bytes(body.subarray(dataStart, dataEnd)),
      properties,
      parameters.get("ifGenerationMatch"),
    );
    return jsonAnswer(JSON.stringify(objectResource(key, live)));
  }
}

function portOf(address: ReturnType<Server["address"]>): number {
  if (!isBound(address)) throw new Error("The stand-in has no port");
  return address.port;
}

function isBound(
  address: ReturnType<Server["address"]>,
): address is AddressInfo {
  return typeof address === "object" && address !== null;
}

function firstChunk(answer: Answer): Answer {
  const [chunk] = answer.chunks ?? [];
  return chunk ? { ...answer, chunks: [chunk] } : answer;
}
