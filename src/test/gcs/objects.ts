import { createHash } from "node:crypto";

import { JsonObject } from "../../json";
import { Refusal } from "./exchange";

/** The bytes of an object, produced on demand so a large one holds no memory. */
export interface Content {
  size: number;
  md5Hash?: string;
  chunks: () => Iterable<Buffer>;
}

const PropertyNames = [
  "cacheControl",
  "contentDisposition",
  "contentEncoding",
  "contentLanguage",
  "contentType",
];

/**
 * The editable metadata of an object, under the names of the JSON API.
 *
 * @see https://cloud.google.com/storage/docs/metadata#editable
 */
export interface Properties {
  fixed: ReadonlyMap<string, string>;
  custom: ReadonlyMap<string, string>;
}

export function toProperties(resource: JsonObject): Properties {
  return {
    fixed: new Map(
      [...resource.toStrings()].filter(([name]) =>
        PropertyNames.includes(name),
      ),
    ),
    custom: resource.object("metadata")?.toStrings() ?? new Map(),
  };
}

export interface LiveObject {
  generation: string;
  updated: string;
  content: Content;
  properties: Properties;
}

export function bytes(data: Buffer): Content {
  return {
    size: data.byteLength,
    md5Hash: createHash("md5").update(data).digest("base64"),
    chunks: () => [data],
  };
}

export function repeated(chunk: Buffer, count: number): Content {
  return {
    size: chunk.byteLength * count,
    *chunks() {
      for (let index = 0; index < count; index++) yield chunk;
    },
  };
}

let lastGeneration = 0;

/**
 * A new generation for each write, such as `1360044097835000`.
 *
 * @see https://cloud.google.com/storage/docs/metadata#generation-number
 */
function nextGeneration(): string {
  lastGeneration = Math.max(lastGeneration + 1, Date.now() * 1000);
  return String(lastGeneration);
}

/**
 * Refuses with 412 unless the live generation is the expected one, where 0
 * stands for "no live object".
 *
 * @see https://cloud.google.com/storage/docs/request-preconditions#special-case
 */
function checkGeneration(
  live: LiveObject | undefined,
  expected: string | null | undefined,
): void {
  if (expected === null || expected === undefined) return;
  if ((live?.generation ?? "0") !== expected)
    throw new Refusal(412, "conditionNotMet");
}

interface BucketOptions {
  /** Whether `allUsers` may read objects, through an IAM binding. */
  publicRead?: boolean;
  publicAccessPrevention?: "enforced" | "inherited";
  /** Rules of the bucket, in the JSON of a bucket resource. */
  lifecycle?: string;
}

/**
 * One bucket. The precondition check and the write happen in one step, once the
 * whole content is there, so concurrent writers are ordered and readers see an
 * object complete or not at all.
 *
 * @see https://cloud.google.com/storage/docs/consistency
 */
export class StandInBucket {
  readonly objects = new Map<string, LiveObject>();
  lifecycle: JsonObject | undefined;
  metageneration = 1;

  constructor(private readonly options: BucketOptions) {
    if (options.lifecycle) this.lifecycle = JsonObject.parse(options.lifecycle);
  }

  /**
   * Enforced public access prevention overrides a grant to `allUsers`.
   *
   * @see https://cloud.google.com/storage/docs/public-access-prevention
   */
  get isPublic(): boolean {
    const { publicRead, publicAccessPrevention } = this.options;
    return publicRead === true && publicAccessPrevention !== "enforced";
  }

  /** @see https://cloud.google.com/storage/docs/json_api/v1/buckets */
  get resource() {
    return {
      kind: "storage#bucket",
      metageneration: String(this.metageneration),
      iamConfiguration: {
        publicAccessPrevention:
          this.options.publicAccessPrevention ?? "inherited",
      },
      lifecycle: this.lifecycle,
    };
  }

  /** @see https://cloud.google.com/storage/docs/json_api/v1/buckets/patch */
  patch(
    lifecycle: JsonObject | undefined,
    ifMetagenerationMatch: string | null,
  ): void {
    if (
      ifMetagenerationMatch !== null &&
      ifMetagenerationMatch !== String(this.metageneration)
    )
      throw new Refusal(412, "conditionNotMet");
    this.lifecycle = lifecycle;
    this.metageneration++;
  }

  read(key: string): LiveObject {
    const live = this.objects.get(key);
    if (!live) throw new Refusal(404, "notFound");
    return live;
  }

  /** @see https://cloud.google.com/storage/docs/xml-api/put-object-upload */
  write(
    key: string,
    content: Content,
    properties: Properties,
    ifGenerationMatch?: string | null,
  ): LiveObject {
    checkGeneration(this.objects.get(key), ifGenerationMatch);
    const live = {
      generation: nextGeneration(),
      updated: new Date().toISOString(),
      content,
      properties,
    };
    this.objects.set(key, live);
    return live;
  }

  /**
   * Copies the data; the properties of the request replace those of the source,
   * and a request without any keeps them.
   *
   * @see https://cloud.google.com/storage/docs/json_api/v1/objects/rewrite
   */
  rewrite(
    source: string,
    destination: string,
    properties: Properties | undefined,
    parameters: URLSearchParams,
  ): LiveObject {
    const live = this.read(source);
    checkGeneration(live, parameters.get("ifSourceGenerationMatch"));
    return this.write(
      destination,
      live.content,
      properties ?? live.properties,
      parameters.get("ifGenerationMatch"),
    );
  }

  /** @see https://cloud.google.com/storage/docs/json_api/v1/objects/delete */
  remove(key: string): void {
    this.read(key);
    this.objects.delete(key);
  }
}

/** @see https://cloud.google.com/storage/docs/json_api/v1/objects */
export function objectResource(name: string, live: LiveObject) {
  const { generation, updated, content, properties } = live;
  return {
    kind: "storage#object",
    name,
    generation,
    updated,
    size: String(content.size),
    md5Hash: content.md5Hash,
    ...Object.fromEntries(properties.fixed),
    metadata: Object.fromEntries(properties.custom),
  };
}
