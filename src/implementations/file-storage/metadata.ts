import { validateHeaderName } from "node:http";

export const MetadataHeaderPrefix = "x-goog-meta-";

const PlainValue = /^[\x21-\x7e]+(?: [\x21-\x7e]+)*$/;
const EncodedPrefix = "=?UTF-8?B?";
const EncodedSuffix = "?=";

/**
 * Lowercases metadata keys, as the headers of a signed upload do, and rejects
 * keys that only differ by casing.
 *
 * @throws Error if two keys collide once lowercased
 * @throws TypeError if a key cannot be part of a header name
 */
export function normalizeMetadataKeys(
  metadata: Record<string, string> = {},
): ReadonlyMap<string, string> {
  const normalized = new Map<string, string>();
  for (const [key, value] of Object.entries(metadata)) {
    const name = key.toLowerCase();
    validateHeaderName(`${MetadataHeaderPrefix}${name}`);
    if (normalized.has(name))
      throw new Error(
        `Metadata key '${key}' collides with another one: uploads store metadata keys in lowercase as '${name}'`,
      );
    normalized.set(name, value);
  }
  return normalized;
}

/** @see https://cloud.google.com/storage/docs/metadata#editable */
function encodeHeaderValue(value: string): string {
  return value === "" ||
    (PlainValue.test(value) && !value.startsWith(EncodedPrefix))
    ? value
    : `${EncodedPrefix}${Buffer.from(value).toString("base64")}${EncodedSuffix}`;
}

function decodeHeaderValue(value: string): string {
  return value.startsWith(EncodedPrefix) && value.endsWith(EncodedSuffix)
    ? Buffer.from(
        value.slice(EncodedPrefix.length, -EncodedSuffix.length),
        "base64",
      ).toString()
    : value;
}

export function metadataHeaders(
  metadata: ReadonlyMap<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    [...metadata].map(([key, value]) => [
      `${MetadataHeaderPrefix}${key}`,
      encodeHeaderValue(value),
    ]),
  );
}

export function readMetadata(
  stored: ReadonlyMap<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    [...stored].map(([key, value]) => [key, decodeHeaderValue(value)]),
  );
}
