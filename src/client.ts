import type { IncomingMessage } from "node:http";

import type { Credentials } from "./credentials";
import { hasStatus, HttpClient, type HttpRequest } from "./http";
import { JsonObject } from "./json";
import { encodeKey, encodeSegment, signUrl } from "./signed-url";

const NotFound = 404;
const JsonHeaders = { "Content-Type": "application/json" };

/** Accepts an operation only while no live object has the name. */
const NoLiveObject = "0";

/**
 * The precondition of the XML API that makes a write create-only.
 *
 * @see https://cloud.google.com/storage/docs/request-preconditions
 */
export const CreateOnlyHeaders = {
  "x-goog-if-generation-match": NoLiveObject,
};

/** The object properties that a rewrite must repeat to keep them. */
export interface ObjectProperties {
  cacheControl: string | undefined;
  contentDisposition: string | undefined;
  contentEncoding: string | undefined;
  contentLanguage: string | undefined;
  contentType: string | undefined;
  metadata: ReadonlyMap<string, string>;
}

/**
 * The fields the module reads from an object resource.
 *
 * @see https://cloud.google.com/storage/docs/json_api/v1/objects
 */
export interface StoredObject extends ObjectProperties {
  generation: string;
  size: string;
  updated: string;
  md5Hash: string | undefined;
}

/** @see https://cloud.google.com/storage/docs/lifecycle */
export interface DeleteRule {
  action: { type: "Delete" };
  condition: { age: number; matchesPrefix: string[] };
}

export interface ObjectAddress {
  bucket: string;
  key: string;
}

export interface RewriteRequest {
  bucket: string;
  sourceKey: string;
  destinationKey: string;
  /** Refuses with 412 when the destination exists or the source changed. */
  createOnlyFrom?: StoredObject;
  /** Replaces the properties copied from the source. */
  properties?: ObjectProperties;
}

function toStoredObject(resource: JsonObject): StoredObject {
  return {
    generation: resource.requiredString("generation"),
    size: resource.requiredString("size"),
    updated: resource.requiredString("updated"),
    md5Hash: resource.string("md5Hash"),
    cacheControl: resource.string("cacheControl"),
    contentDisposition: resource.string("contentDisposition"),
    contentEncoding: resource.string("contentEncoding"),
    contentLanguage: resource.string("contentLanguage"),
    contentType: resource.string("contentType"),
    metadata: resource.object("metadata")?.toStrings() ?? new Map(),
  };
}

/** An empty body makes a rewrite keep the properties of the source. */
function rewriteContent(properties?: ObjectProperties) {
  return properties
    ? {
        headers: JsonHeaders,
        body: JSON.stringify({
          ...properties,
          metadata: Object.fromEntries(properties.metadata),
        }),
      }
    : {};
}

function bucketPath(bucket: string): string {
  return `/storage/v1/b/${encodeSegment(bucket)}`;
}

function objectPath({ bucket, key }: ObjectAddress): string {
  return `${bucketPath(bucket)}/o/${encodeSegment(key)}`;
}

function xmlPath({ bucket, key }: ObjectAddress): string {
  return `/${encodeSegment(bucket)}/${encodeKey(key)}`;
}

async function unlessMissing<T>(work: Promise<T>): Promise<T | undefined> {
  try {
    return await work;
  } catch (error) {
    if (hasStatus(error, NotFound)) return undefined;
    throw error;
  }
}

/** The Cloud Storage calls of one configured storage. */
export class GcsClient {
  constructor(
    private readonly endpoint: string,
    private readonly credentials: Credentials,
    private readonly http: HttpClient,
  ) {}

  async signedUrl(
    method: "GET" | "PUT",
    address: ObjectAddress,
    expiresIn: number,
    headers: Record<string, string> = {},
  ): Promise<string> {
    return signUrl(
      {
        method,
        origin: this.endpoint,
        path: xmlPath(address),
        headers,
        expiresIn,
      },
      await this.credentials.signer(),
    );
  }

  /** Uploads through the XML API, which takes the headers of a signed upload. */
  async create(
    address: ObjectAddress,
    body: Uint8Array,
    headers: Record<string, string>,
  ): Promise<void> {
    await this.http.send(
      await this.#authorized({
        method: "PUT",
        path: xmlPath(address),
        headers: { ...headers, ...CreateOnlyHeaders },
        body,
      }),
    );
  }

  async find(address: ObjectAddress): Promise<StoredObject | undefined> {
    const answer = await unlessMissing(
      this.#send({ method: "GET", path: objectPath(address) }),
    );
    return answer === undefined
      ? undefined
      : toStoredObject(JsonObject.parse(answer));
  }

  /** Opens the bytes as stored: `Accept-Encoding` turns off decompression. */
  async read(address: ObjectAddress): Promise<IncomingMessage | undefined> {
    const request = await this.#authorized({
      method: "GET",
      path: `${objectPath(address)}?alt=media`,
      headers: { "Accept-Encoding": "gzip" },
    });
    return unlessMissing(this.http.open(request));
  }

  /** Deletes an object; a missing one is already deleted. */
  async remove(address: ObjectAddress): Promise<void> {
    await unlessMissing(
      this.#send({ method: "DELETE", path: objectPath(address) }),
    );
  }

  /**
   * Copies an object inside its bucket, without reading its bytes, and
   * publishes data and properties in one step.
   *
   * @see https://cloud.google.com/storage/docs/json_api/v1/objects/rewrite
   */
  async rewrite(request: RewriteRequest): Promise<StoredObject> {
    const { bucket, sourceKey, destinationKey, createOnlyFrom } = request;
    const path = `${objectPath({ bucket, key: sourceKey })}/rewriteTo${objectPath(
      { bucket, key: destinationKey },
    ).slice("/storage/v1".length)}`;
    const query = new URLSearchParams();
    if (createOnlyFrom) {
      query.set("ifGenerationMatch", NoLiveObject);
      query.set("ifSourceGenerationMatch", createOnlyFrom.generation);
    }
    for (;;) {
      const answer = await this.#send({
        method: "POST",
        path: `${path}?${query.toString()}`,
        ...rewriteContent(request.properties),
      });
      const progress = JsonObject.parse(answer);
      const resource = progress.object("resource");
      if (resource) return toStoredObject(resource);
      query.set("rewriteToken", progress.requiredString("rewriteToken"));
    }
  }

  /** @see https://cloud.google.com/storage/docs/json_api/v1/buckets */
  async bucket(name: string): Promise<JsonObject> {
    return JsonObject.parse(
      await this.#send({ method: "GET", path: bucketPath(name) }),
    );
  }

  /** Replaces the lifecycle rules, unless the bucket changed since `metageneration`. */
  async setLifecycle(
    name: string,
    metageneration: string,
    rule: readonly (JsonObject | DeleteRule)[],
  ): Promise<void> {
    await this.#send({
      method: "PATCH",
      path: `${bucketPath(name)}?ifMetagenerationMatch=${metageneration}`,
      headers: JsonHeaders,
      body: JSON.stringify({ lifecycle: { rule } }),
    });
  }

  destroy(): void {
    this.http.destroy();
  }

  async #send(request: Omit<HttpRequest, "origin">): Promise<string> {
    return this.http.send(await this.#authorized(request));
  }

  async #authorized(
    request: Omit<HttpRequest, "origin">,
  ): Promise<HttpRequest> {
    return {
      ...request,
      origin: this.endpoint,
      headers: {
        ...request.headers,
        ...(await this.credentials.authorization()),
      },
    };
  }
}
