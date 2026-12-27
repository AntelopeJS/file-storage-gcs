import { createHash } from "node:crypto";

import type { Signer } from "./credentials";

const Algorithm = "GOOG4-RSA-SHA256";
const UnsignedPayload = "UNSIGNED-PAYLOAD";
const MaxExpiration = 604_800;
const DateLength = "YYYYMMDD".length;

export interface SignedRequest {
  method: "GET" | "PUT";
  origin: string;
  /** Percent-encoded path of the object. */
  path: string;
  /** Headers the request must carry, with these values. */
  headers: Record<string, string>;
  /** Lifetime of the URL, in seconds. */
  expiresIn: number;
}

/** Percent-encodes everything but unreserved characters. */
export function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** Percent-encodes an object name and keeps its slashes. */
export function encodeKey(key: string): string {
  return key.split("/").map(encodeSegment).join("/");
}

function canonicalValue(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function compareNames([left]: string[], [right]: string[]): number {
  return (left ?? "") < (right ?? "") ? -1 : 1;
}

/**
 * Signs a URL with the V4 process, valid for this method, path and headers.
 *
 * @see https://cloud.google.com/storage/docs/authentication/canonical-requests
 * @see https://cloud.google.com/storage/docs/authentication/signatures
 * @throws RangeError when the lifetime is not a whole number of seconds from 1
 * to the 7 days Cloud Storage allows
 */
export async function signUrl(
  request: SignedRequest,
  signer: Signer,
): Promise<string> {
  const { method, origin, path, expiresIn } = request;
  if (
    !Number.isInteger(expiresIn) ||
    expiresIn < 1 ||
    expiresIn > MaxExpiration
  )
    throw new RangeError(
      `A signed URL lives a whole number of seconds from 1 to ${MaxExpiration}, not ${expiresIn}`,
    );
  const timestamp = new Date().toISOString().replace(/[-:]|\.\d+/g, "");
  const scope = `${timestamp.slice(0, DateLength)}/auto/storage/goog4_request`;
  const headers = Object.entries(request.headers)
    .map(([name, value]) => [name.toLowerCase(), canonicalValue(value)])
    .concat([["host", new URL(origin).host]])
    .sort(compareNames);
  const signedHeaders = headers.map(([name]) => name).join(";");
  const query = [
    ["X-Goog-Algorithm", Algorithm],
    ["X-Goog-Credential", `${signer.email}/${scope}`],
    ["X-Goog-Date", timestamp],
    ["X-Goog-Expires", String(expiresIn)],
    ["X-Goog-SignedHeaders", signedHeaders],
  ]
    .map(([name = "", value = ""]) => `${name}=${encodeSegment(value)}`)
    .join("&");
  const canonicalRequest = [
    method,
    path,
    query,
    ...headers.map(([name, value]) => `${name}:${value}`),
    "",
    signedHeaders,
    UnsignedPayload,
  ].join("\n");
  const signature = await signer.sign(
    [
      Algorithm,
      timestamp,
      scope,
      createHash("sha256").update(canonicalRequest).digest("hex"),
    ].join("\n"),
  );
  return `${origin}${path}?${query}&X-Goog-Signature=${signature}`;
}
