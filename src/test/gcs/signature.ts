import { createHash, type KeyObject, verify } from "node:crypto";

import { header, type Received, Refusal } from "./exchange";

const SignatureParameter = "X-Goog-Signature";
const RequiredParameters = {
  algorithm: "X-Goog-Algorithm",
  credential: "X-Goog-Credential",
  date: "X-Goog-Date",
  expires: "X-Goog-Expires",
  signedHeaders: "X-Goog-SignedHeaders",
};
const MaxExpiration = 604_800;
const EarlyUse = 15 * 60;
const MillisecondsPerSecond = 1000;

/** Characters a resource path must percent-encode. */
const ReservedCharacters = /[?=!#$&'()*+,:;@[\]"]/;

/** Extension headers that a signed URL must list, all but this one. */
const OptionalExtension = "x-goog-content-sha256";

export function isSigned(request: Received): boolean {
  return request.parameters.has(SignatureParameter);
}

function mismatch(): Refusal {
  return new Refusal(403, "SignatureDoesNotMatch");
}

function parameter(request: Received, name: string): string {
  const value = request.parameters.get(name);
  if (value === null) throw mismatch();
  return value;
}

function parseDate(date: string): number {
  const parts = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(date);
  if (!parts) throw mismatch();
  const [year, month, day, hour, minute, second] = parts.slice(1);
  return Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
}

/** @see https://cloud.google.com/storage/docs/authentication/signatures#active_datetime */
function checkLifetime(request: Received): void {
  const start = parseDate(parameter(request, RequiredParameters.date));
  const lifetime = Number(parameter(request, RequiredParameters.expires));
  if (!(lifetime > 0 && lifetime <= MaxExpiration))
    throw new Refusal(400, "InvalidArgument");
  if (Date.now() < start - EarlyUse * MillisecondsPerSecond) throw mismatch();
  if (Date.now() > start + lifetime * MillisecondsPerSecond)
    throw new Refusal(400, "ExpiredToken");
}

/** @see https://cloud.google.com/storage/docs/authentication/canonical-requests#required-headers */
function checkSignedHeaders(request: Received, signed: string[]): void {
  const extensions = Object.keys(request.message.headers).filter(
    (name) =>
      (name.startsWith("x-goog-") && name !== OptionalExtension) ||
      name.startsWith("x-amz-"),
  );
  if (!["host", ...extensions].every((name) => signed.includes(name)))
    throw mismatch();
}

/** @see https://cloud.google.com/storage/docs/authentication/canonical-requests */
function canonicalRequest(request: Received, signed: string[]): string {
  if (ReservedCharacters.test(request.path)) throw mismatch();
  const query = request.query
    .split("&")
    .filter((pair) => !pair.startsWith(`${SignatureParameter}=`))
    .sort()
    .join("&");
  const headers = [...signed]
    .sort()
    .map((name) => `${name}:${(header(request, name) ?? "").trim()}\n`)
    .join("");
  return [
    request.method,
    request.path,
    query,
    headers,
    signed.join(";"),
    "UNSIGNED-PAYLOAD",
  ].join("\n");
}

/**
 * Checks a V4 signed URL against the request that carries it.
 *
 * @see https://cloud.google.com/storage/docs/access-control/signed-urls
 */
export function checkSignature(
  request: Received,
  keys: ReadonlyMap<string, KeyObject>,
): void {
  const algorithm = parameter(request, RequiredParameters.algorithm);
  const credential = parameter(request, RequiredParameters.credential);
  const date = parameter(request, RequiredParameters.date);
  const signedHeaders = parameter(request, RequiredParameters.signedHeaders);
  const [email = "", ...scope] = credential.split("/");
  const key = keys.get(email);
  const [day, , service, type] = scope;
  if (
    !key ||
    algorithm !== "GOOG4-RSA-SHA256" ||
    day !== date.slice(0, "YYYYMMDD".length) ||
    service !== "storage" ||
    type !== "goog4_request"
  )
    throw mismatch();
  const signed = signedHeaders.split(";");
  checkSignedHeaders(request, signed);
  const digest = createHash("sha256")
    .update(canonicalRequest(request, signed))
    .digest("hex");
  const message = [algorithm, date, scope.join("/"), digest].join("\n");
  const signature = Buffer.from(parameter(request, SignatureParameter), "hex");
  if (!verify("RSA-SHA256", Buffer.from(message), key, signature))
    throw mismatch();
  checkLifetime(request);
}
