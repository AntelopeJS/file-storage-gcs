import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { GoogleAuth } from "google-auth-library";

import type { HttpClient } from "./http";
import { JsonObject } from "./json";

const MillisecondsPerSecond = 1000;
const SigningDigest = "RSA-SHA256";
const DefaultTokenUri = "https://oauth2.googleapis.com/token";
const JwtBearerGrant = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const AssertionLifetime = 3600;

const TokenRefreshMarginSeconds = 300;

const StorageScope = "https://www.googleapis.com/auth/devstorage.full_control";

const CloudPlatformScope = "https://www.googleapis.com/auth/cloud-platform";

/**
 * No call of the module names a project. Without a value, the library asks the
 * Resource Manager API for one and fails when the account may not read it.
 */
const UnusedProject = "unused";

export interface ServiceAccountKey {
  /** `client_email` of the key file. */
  clientEmail: string;
  /** `private_key` of the key file, a PEM with real line breaks. */
  privateKey: string;
  /** `token_uri` of the key file. Defaults to Google's OAuth 2.0 endpoint. */
  tokenUri?: string;
}

export interface Signer {
  email: string;
  /** Resolves to the hex RSA-SHA256 signature of `message`. */
  sign: (message: string) => Promise<string>;
}

export interface Credentials {
  authorization: () => Promise<Record<string, string>>;
  signer: () => Promise<Signer>;
}

function localSigner(email: string, key: KeyObject): Signer {
  return {
    email,
    sign: (message) =>
      Promise.resolve(
        sign(SigningDigest, Buffer.from(message), key).toString("hex"),
      ),
  };
}

function signedAssertion(email: string, key: KeyObject, audience: string) {
  const issuedAt = Math.floor(Date.now() / MillisecondsPerSecond);
  const claims = {
    iss: email,
    scope: StorageScope,
    aud: audience,
    iat: issuedAt,
    exp: issuedAt + AssertionLifetime,
  };
  const message = [{ alg: "RS256", typ: "JWT" }, claims]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .join(".");
  const signature = sign(SigningDigest, Buffer.from(message), key);
  return `${message}.${signature.toString("base64url")}`;
}

/**
 * Signs URLs locally and trades a signed assertion for access tokens.
 *
 * @see https://developers.google.com/identity/protocols/oauth2/service-account
 * @throws Error when `privateKey` is not a private key in PEM format
 */
export function serviceAccountCredentials(
  account: ServiceAccountKey,
  http: HttpClient,
): Credentials {
  const { clientEmail, tokenUri = DefaultTokenUri } = account;
  const key = createPrivateKey(account.privateKey);
  const signer = localSigner(clientEmail, key);
  const endpoint = new URL(tokenUri);
  let token: Promise<string> | undefined;
  let refreshAt = 0;

  async function requestToken(): Promise<string> {
    const answer = await http.send({
      method: "POST",
      origin: endpoint.origin,
      path: endpoint.pathname,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: JwtBearerGrant,
        assertion: signedAssertion(clientEmail, key, tokenUri),
      }).toString(),
    });
    const granted = JsonObject.parse(answer);
    const lifetime = granted.number("expires_in") ?? 0;
    refreshAt =
      Date.now() +
      (lifetime - TokenRefreshMarginSeconds) * MillisecondsPerSecond;
    return granted.requiredString("access_token");
  }

  function currentToken(): Promise<string> {
    if (token !== undefined && Date.now() < refreshAt) return token;
    refreshAt = Infinity;
    token = requestToken().catch((error: unknown) => {
      refreshAt = 0;
      throw error;
    });
    return token;
  }

  return {
    authorization: async () => ({
      Authorization: `Bearer ${await currentToken()}`,
    }),
    signer: () => Promise.resolve(signer),
  };
}

export interface ApplicationDefaultOptions {
  iamEndpoint: string;
  /** Account to sign as. Defaults to the one the credentials belong to. */
  signingServiceAccount?: string | undefined;
  /** Seconds the credential sources may take to answer. */
  timeout: number;
}

/**
 * Uses the credentials of the environment, such as workload identity. Without
 * a private key at hand, URLs are signed by the `signBlob` method of the IAM API.
 * The library shares one pending request between its callers, so a failure
 * replaces its instance: later calls must not wait for a request that hangs.
 *
 * @see https://cloud.google.com/iam/docs/reference/credentials/rest/v1/projects.serviceAccounts/signBlob
 */
export function applicationDefaultCredentials(
  options: ApplicationDefaultOptions,
  http: HttpClient,
): Credentials {
  const openAuth = () =>
    new GoogleAuth({
      scopes: [CloudPlatformScope],
      projectId: UnusedProject,
    });
  let auth = openAuth();
  let signer: Promise<Signer> | undefined;

  async function ask<T>(
    question: (source: GoogleAuth) => Promise<T>,
  ): Promise<T> {
    const asked = auth;
    try {
      return await within(options.timeout, question(asked));
    } catch (error) {
      if (auth === asked) auth = openAuth();
      throw error;
    }
  }

  async function authorization(): Promise<Record<string, string>> {
    return Object.fromEntries(
      await ask((source) => source.getRequestHeaders()),
    );
  }

  function remoteSigner(email: string): Signer {
    return {
      email,
      sign: async (message) => {
        const answer = await http.send({
          method: "POST",
          origin: options.iamEndpoint,
          path: `/v1/projects/-/serviceAccounts/${encodeURIComponent(email)}:signBlob`,
          headers: {
            ...(await authorization()),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            payload: Buffer.from(message).toString("base64"),
          }),
        });
        const signature = JsonObject.parse(answer).requiredString("signedBlob");
        return Buffer.from(signature, "base64").toString("hex");
      },
    };
  }

  async function findSigner(): Promise<Signer> {
    if (options.signingServiceAccount)
      return remoteSigner(options.signingServiceAccount);
    const { client_email: email, private_key: privateKey } = await ask(
      (source) => source.getCredentials(),
    );
    if (!email)
      throw new Error(
        "The application default credentials name no service account: set signingServiceAccount",
      );
    return privateKey
      ? localSigner(email, createPrivateKey(privateKey))
      : remoteSigner(email);
  }

  return {
    authorization,
    signer: () => {
      signer ??= findSigner().catch((error: unknown) => {
        signer = undefined;
        throw error;
      });
      return signer;
    },
  };
}

async function within<T>(timeout: number, work: Promise<T>): Promise<T> {
  const timer = new AbortController();
  const expiry = delay(timeout * MillisecondsPerSecond, undefined, {
    signal: timer.signal,
  }).then(() => {
    throw new Error(
      `The Google credentials gave no answer within ${timeout} seconds`,
    );
  });
  try {
    return await Promise.race([work, expiry]);
  } finally {
    timer.abort();
  }
}
