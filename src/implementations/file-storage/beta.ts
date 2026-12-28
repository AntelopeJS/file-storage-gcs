import { createHash, randomUUID } from "node:crypto";
import { validateHeaderValue } from "node:http";
import { extname } from "node:path";
import {
  type FileMetadata,
  FileConflictError,
  FileNotFoundError,
  isStagedKey,
  type PresignedReadResponse,
  type PresignedUploadResponse,
  type PromoteFileResponse,
  type ReadFileResponse,
  stripStagingPrefix,
  toStagedKey,
  type UploadConstraints,
  type UploadRequest,
  UploadValidationError,
  type Visibility,
  type WriteFileResponse,
} from "@antelopejs/interface-file-storage";

import {
  CreateOnlyHeaders,
  type GcsClient,
  isMissingObject,
  type ObjectAddress,
} from "../../client";
import { hasStatus, HttpError } from "../../http";
import { getStorage, type StorageConfig } from "../../index";
import { encodeKey } from "../../signed-url";
import {
  metadataHeaders,
  normalizeMetadataKeys,
  readMetadata,
} from "./metadata";
import { assertPrivateBucket } from "./private-bucket";
import { promote, unpromotedMetadata } from "./promotion";

const PreconditionFailed = 412;
const DefaultMimetype = "application/octet-stream";
const PathTrimRegex = /^\/|\/$/g;
const VisibilityKeyPrefix = "__visibility__/";
const PrivateKeyPrefix = `${VisibilityKeyPrefix}private/`;
const PublicKeyPrefix = `${VisibilityKeyPrefix}public/`;
const MillisecondsPerSecond = 1000;

function normalizePathPrefix(path = ""): string {
  const normalizedPath = path.replace(PathTrimRegex, "");
  return normalizedPath && `${normalizedPath}/`;
}

function generateResourceKey(
  request: UploadRequest,
  visibility: Visibility | undefined,
): string {
  const generatedKey = `${normalizePathPrefix(request.path)}${randomUUID()}${extname(request.filename)}`;
  const baseKey = visibility
    ? `${VisibilityKeyPrefix}${visibility}/${generatedKey}`
    : generatedKey;
  return request.staging ? toStagedKey(baseKey) : baseKey;
}

function visibilityForKey(
  resourceKey: string,
  config: StorageConfig,
): Visibility {
  const key = stripStagingPrefix(resourceKey);
  if (key.startsWith(PrivateKeyPrefix)) return "private";
  if (key.startsWith(PublicKeyPrefix)) return "public";
  return config.defaultVisibility;
}

async function bucketForKey(
  resourceKey: string,
  config: StorageConfig,
  client: GcsClient,
): Promise<string> {
  if (!stripStagingPrefix(resourceKey).startsWith(PrivateKeyPrefix))
    return config.bucket;
  if (!config.attachmentPrivateBucket)
    throw new Error(
      "attachmentPrivateBucket is required for private overrides",
    );
  await assertPrivateBucket(client, config.attachmentPrivateBucket);
  return config.attachmentPrivateBucket;
}

interface LocatedObject extends ObjectAddress {
  client: GcsClient;
  config: StorageConfig;
}

async function locate(key: string, storage?: string): Promise<LocatedObject> {
  const { client, config } = getStorage(storage);
  return {
    client,
    config,
    bucket: await bucketForKey(key, config, client),
    key,
  };
}

/**
 * Picks the key and the bucket of a new file. The key of a private file names
 * its visibility when the storage has a private bucket, so a stored key without
 * one always means the main bucket.
 *
 * @throws Error when the path of the request makes the key name another visibility
 */
async function allocate(
  request: UploadRequest,
  storage?: string,
): Promise<LocatedObject> {
  const { config } = getStorage(storage);
  const requested = request.visibility ?? config.defaultVisibility;
  const isPrivate = requested === "private";
  const visibility =
    isPrivate && config.attachmentPrivateBucket
      ? "private"
      : request.visibility;
  const key = generateResourceKey(request, visibility);
  if (visibilityForKey(key, config) !== requested)
    throw new Error(
      `Path '${request.path}' names a visibility other than '${requested}': set visibility instead`,
    );
  const target = await locate(key, storage);
  if (isPrivate) await assertPrivateBucket(target.client, target.bucket);
  return target;
}

function validateUploadRequest(
  request: UploadRequest,
  constraints?: UploadConstraints,
): void {
  const maxSize = constraints?.maxSize;
  if (maxSize !== undefined && request.size > maxSize)
    throw new UploadValidationError(
      `File size ${request.size} exceeds maximum allowed size ${maxSize}`,
      "SIZE_EXCEEDED",
    );
  const allowedMimetypes = constraints?.allowedMimetypes ?? [];
  if (
    allowedMimetypes.length > 0 &&
    !allowedMimetypes.includes(request.mimetype)
  )
    throw new UploadValidationError(
      `MIME type '${request.mimetype}' is not allowed. Allowed types: ${allowedMimetypes.join(", ")}`,
      "MIMETYPE_NOT_ALLOWED",
    );
}

function buildObjectHeaders(request: UploadRequest) {
  validateHeaderValue("Content-Type", request.mimetype);
  return {
    "Content-Type": request.mimetype,
    ...metadataHeaders(
      unpromotedMetadata(
        new Map([
          ["filename", request.filename],
          ...normalizeMetadataKeys(request.metadata),
        ]),
      ),
    ),
  };
}

function buildPublicReadUrl(
  resourceKey: string,
  config: StorageConfig,
): string | undefined {
  if (visibilityForKey(resourceKey, config) !== "public" || !config.publicUrl)
    return undefined;
  return `${config.publicUrl.replace(/\/$/, "")}/${encodeKey(resourceKey)}`;
}

async function isOwnWrite(
  target: LocatedObject,
  body: Uint8Array,
  error: HttpError,
): Promise<boolean> {
  if (error.attempt === 1) return false;
  const stored = await target.client.find(target);
  return stored?.md5Hash === createHash("md5").update(body).digest("base64");
}

export namespace internal {
  export const promoteFile = async (
    resourceKey: string,
    storage?: string,
  ): Promise<PromoteFileResponse> => {
    if (!isStagedKey(resourceKey)) return { resourceKey };
    const destinationKey = stripStagingPrefix(resourceKey);
    const { client, bucket } = await locate(resourceKey, storage);
    await promote({ client, bucket, sourceKey: resourceKey, destinationKey });
    return { resourceKey: destinationKey };
  };

  export const createUploadUrl = async (
    request: UploadRequest,
    constraints?: UploadConstraints,
    storage?: string,
  ): Promise<PresignedUploadResponse> => {
    validateUploadRequest(request, constraints);
    const signedHeaders = {
      ...buildObjectHeaders(request),
      ...CreateOnlyHeaders,
      "x-goog-content-length-range": `${request.size},${request.size}`,
    };
    const target = await allocate(request, storage);
    const expiresIn = target.config.defaultUploadExpiration;
    const expiresAt = Date.now() + expiresIn * MillisecondsPerSecond;
    return {
      uploadUrl: await target.client.signedUrl(
        "PUT",
        target,
        expiresIn,
        signedHeaders,
      ),
      resourceKey: target.key,
      expiresAt,
      headers: { ...signedHeaders, "Content-Length": String(request.size) },
    };
  };

  export const writeFile = async (
    request: UploadRequest,
    body: Uint8Array,
    constraints?: UploadConstraints,
    storage?: string,
  ): Promise<WriteFileResponse> => {
    validateUploadRequest(request, constraints);
    if (body.byteLength !== request.size)
      throw new UploadValidationError(
        `Body size ${body.byteLength} differs from the declared size ${request.size}`,
        "SIZE_EXCEEDED",
      );
    const headers = buildObjectHeaders(request);
    const target = await allocate(request, storage);
    try {
      await target.client.create(target, body, headers);
    } catch (error) {
      if (!hasStatus(error, PreconditionFailed)) throw error;
      if (!(await isOwnWrite(target, body, error)))
        throw new FileConflictError(target.key);
    }
    return { resourceKey: target.key };
  };

  export const createReadUrl = async (
    resourceKey: string,
    expiresIn?: number,
    storage?: string,
  ): Promise<PresignedReadResponse> => {
    const publicUrl = buildPublicReadUrl(
      resourceKey,
      getStorage(storage).config,
    );
    if (publicUrl !== undefined) return { url: publicUrl };
    const target = await locate(resourceKey, storage);
    const lifetime = expiresIn ?? target.config.defaultReadExpiration;
    const expiresAt = Date.now() + lifetime * MillisecondsPerSecond;
    return {
      url: await target.client.signedUrl("GET", target, lifetime),
      expiresAt,
    };
  };

  export const readFile = async (
    resourceKey: string,
    storage?: string,
  ): Promise<ReadFileResponse> => {
    const target = await locate(resourceKey, storage);
    const body = await target.client.read(target);
    if (!body) throw new FileNotFoundError(resourceKey);
    return {
      body,
      size: Number(body.headers["content-length"] ?? 0),
      mimetype: body.headers["content-type"] ?? DefaultMimetype,
    };
  };

  export const deleteFile = async (
    resourceKey: string,
    storage?: string,
  ): Promise<void> => {
    const target = await locate(resourceKey, storage);
    await target.client.remove(target);
  };

  export const fileExists = async (
    resourceKey: string,
    storage?: string,
  ): Promise<boolean> => {
    const target = await locate(resourceKey, storage);
    return (await target.client.find(target)) !== undefined;
  };

  export const getFileMetadata = async (
    resourceKey: string,
    storage?: string,
  ): Promise<FileMetadata> => {
    const target = await locate(resourceKey, storage);
    const stored = await target.client.find(target);
    if (!stored) throw new FileNotFoundError(resourceKey);
    const metadata = readMetadata(stored.metadata);
    return {
      resourceKey,
      filename: metadata.filename ?? "",
      size: Number(stored.size),
      mimetype: stored.contentType ?? DefaultMimetype,
      lastModified: Date.parse(stored.updated),
      metadata,
    };
  };

  export const moveFile = async (
    sourceKey: string,
    destKey: string,
    storage?: string,
  ): Promise<void> => {
    if (sourceKey === destKey) return;
    const { client, bucket } = await locate(sourceKey, storage);
    const destination = await locate(destKey, storage);
    if (bucket !== destination.bucket) {
      if (!(await client.find({ bucket, key: sourceKey }))) return;
      throw new Error("Cannot move a file across visibility boundaries");
    }
    try {
      await client.rewrite({ bucket, sourceKey, destinationKey: destKey });
    } catch (error) {
      if (isMissingObject(error)) return;
      throw error;
    }
    await client.remove({ bucket, key: sourceKey });
  };
}
