import { createHash } from "node:crypto";
import {
  FileConflictError,
  FileNotFoundError,
} from "@antelopejs/interface-file-storage";

import type { GcsClient, ObjectProperties, StoredObject } from "../../client";
import { hasStatus } from "../../http";

const OriginPrefix = "antelope-promotion-";
const OriginKey = `${OriginPrefix}origin`;
const UnpromotedOrigin = "unpromoted";
const NotFound = 404;

export interface PromotionTarget {
  client: GcsClient;
  bucket: string;
  sourceKey: string;
  destinationKey: string;
}

/** Replaces the reserved fields of metadata by the origin of the object. */
function withOrigin(
  metadata: ReadonlyMap<string, string>,
  value: string,
): ReadonlyMap<string, string> {
  const fields = [...metadata].filter(([key]) => !key.startsWith(OriginPrefix));
  return new Map([...fields, [OriginKey, value]]);
}

/** Marks the metadata of an upload as not promoted, whatever it claimed. */
export function uploadMetadata(
  metadata: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  return withOrigin(metadata, UnpromotedOrigin);
}

function origin(target: PromotionTarget): string {
  const identity = JSON.stringify([
    target.bucket,
    target.sourceKey,
    target.destinationKey,
  ]);
  return createHash("sha256").update(identity).digest("hex");
}

function hasOrigin(object: StoredObject, target: PromotionTarget): boolean {
  return object.metadata.get(OriginKey) === origin(target);
}

async function isPublished(target: PromotionTarget): Promise<boolean> {
  const { client, bucket, destinationKey } = target;
  const published = await client.find({ bucket, key: destinationKey });
  if (!published) return false;
  if (!hasOrigin(published, target))
    throw new FileConflictError(destinationKey);
  return true;
}

function publishedProperties(
  source: StoredObject,
  target: PromotionTarget,
): ObjectProperties {
  const {
    cacheControl,
    contentDisposition,
    contentEncoding,
    contentLanguage,
    contentType,
  } = source;
  return {
    cacheControl,
    contentDisposition,
    contentEncoding,
    contentLanguage,
    contentType,
    metadata: withOrigin(source.metadata, origin(target)),
  };
}

async function publish(target: PromotionTarget): Promise<void> {
  const { client, bucket, sourceKey, destinationKey } = target;
  const source = await client.find({ bucket, key: sourceKey });
  if (!source) throw new FileNotFoundError(sourceKey);
  try {
    const published = await client.rewrite({
      bucket,
      sourceKey,
      destinationKey,
      createOnlyFrom: source,
      properties: publishedProperties(source, target),
    });
    if (!hasOrigin(published, target) || published.size !== source.size)
      throw new Error(`Promotion to ${destinationKey} could not be verified`);
  } catch (error) {
    if (hasStatus(error, NotFound)) throw new FileNotFoundError(sourceKey);
    throw error;
  }
}

/**
 * Publishes a staged object at its final key with one conditional rewrite, then
 * removes the source. After a failure, the origin stored on the destination
 * tells a publication whose answer was lost from an object of another source.
 */
export async function promote(target: PromotionTarget): Promise<void> {
  if (!(await isPublished(target))) {
    try {
      await publish(target);
    } catch (error) {
      if (!(await isPublished(target))) throw error;
    }
  }
  await target.client.remove({ bucket: target.bucket, key: target.sourceKey });
}
