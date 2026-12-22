import {
  generateKeyPairSync,
  type KeyObject,
  randomUUID,
  sign,
  verify,
} from "node:crypto";

import { JsonObject } from "../../json";
import {
  type Answer,
  header,
  jsonAnswer,
  type Received,
  Refusal,
} from "./exchange";

const TokenLifetime = 3600;
const MillisecondsPerSecond = 1000;
const JwtBearerGrant = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const SignBlobPath =
  /^\/v1\/projects\/-\/serviceAccounts\/(?<email>[^/]+):signBlob$/;
const ScopePrefix = "https://www.googleapis.com/auth/";
const MetadataPath = "/computeMetadata/v1/instance";

interface Account {
  email: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
}

function createAccount(name: string): Account {
  const email = `${name}@stand-in.iam.gserviceaccount.com`;
  return { email, ...generateKeyPairSync("rsa", { modulusLength: 2048 }) };
}

/** The accounts, tokens and signatures behind the stand-in. */
export class Identity {
  /** The account whose key the module is given. */
  readonly keyAccount = createAccount("key");
  /** The account a workload runs as, whose key never leaves the IAM API. */
  readonly workloadAccount = createAccount("workload");
  readonly publicKeys = new Map(
    [this.keyAccount, this.workloadAccount].map((account) => [
      account.email,
      account.publicKey,
    ]),
  );
  /** The token of an identity provider that the project federates with. */
  readonly subjectToken = randomUUID();
  readonly #tokens = new Set<string>();

  get privateKeyPem(): string {
    return this.keyAccount.privateKey
      .export({ type: "pkcs8", format: "pem" })
      .toString();
  }

  checkToken(request: Received): void {
    const authorization = header(request, "authorization");
    if (authorization === undefined)
      throw new Refusal(401, "AuthenticationRequired");
    if (!this.#tokens.has(authorization.replace("Bearer ", "")))
      throw new Refusal(401, "InvalidAuthentication");
  }

  answer(request: Received): Answer | undefined {
    if (request.path === "/token") return this.#exchangeAssertion(request);
    if (request.path === "/v1/token") return this.#exchangeSubject(request);
    if (request.path.startsWith(MetadataPath)) return this.#metadata(request);
    const email = SignBlobPath.exec(request.path)?.groups?.email;
    return email === undefined
      ? undefined
      : this.#signBlob(request, decodeURIComponent(email));
  }

  #issueToken(): Answer {
    const token = randomUUID();
    this.#tokens.add(token);
    return jsonAnswer(
      JSON.stringify({
        access_token: token,
        expires_in: TokenLifetime,
        token_type: "Bearer",
      }),
    );
  }

  /** @see https://developers.google.com/identity/protocols/oauth2/service-account#authorizingrequests */
  #exchangeAssertion(request: Received): Answer {
    const form = new URLSearchParams(request.body.toString());
    const [head = "", payload = "", signature = ""] = (
      form.get("assertion") ?? ""
    ).split(".");
    const claims = JsonObject.parse(
      Buffer.from(payload, "base64url").toString(),
    );
    const issuedAt = claims.number("iat") ?? Infinity;
    const expiry = claims.number("exp") ?? 0;
    const now = Date.now() / MillisecondsPerSecond;
    const isValid =
      form.get("grant_type") === JwtBearerGrant &&
      claims.string("iss") === this.keyAccount.email &&
      claims.string("aud")?.endsWith("/token") === true &&
      claims.string("scope")?.startsWith(ScopePrefix) === true &&
      issuedAt <= now &&
      expiry > now &&
      expiry - issuedAt <= TokenLifetime &&
      verify(
        "RSA-SHA256",
        Buffer.from(`${head}.${payload}`),
        this.keyAccount.publicKey,
        Buffer.from(signature, "base64url"),
      );
    return isValid
      ? this.#issueToken()
      : jsonAnswer(JSON.stringify({ error: "invalid_grant" }), 400);
  }

  /** @see https://cloud.google.com/iam/docs/reference/sts/rest/v1/TopLevel/token */
  #exchangeSubject(request: Received): Answer {
    const form = new URLSearchParams(request.body.toString());
    return form.get("subject_token") === this.subjectToken
      ? this.#issueToken()
      : jsonAnswer(JSON.stringify({ error: "invalid_grant" }), 400);
  }

  /** @see https://cloud.google.com/iam/docs/reference/credentials/rest/v1/projects.serviceAccounts/signBlob */
  #signBlob(request: Received, email: string): Answer {
    this.checkToken(request);
    if (email !== this.workloadAccount.email)
      throw new Refusal(403, "forbidden");
    const payload = JsonObject.parse(request.body.toString());
    const signature = sign(
      "RSA-SHA256",
      Buffer.from(payload.requiredString("payload"), "base64"),
      this.workloadAccount.privateKey,
    );
    return jsonAnswer(
      JSON.stringify({
        keyId: "stand-in",
        signedBlob: signature.toString("base64"),
      }),
    );
  }

  /** @see https://cloud.google.com/kubernetes-engine/docs/concepts/workload-identity#instance_metadata */
  #metadata(request: Received): Answer {
    if (header(request, "metadata-flavor") !== "Google")
      throw new Refusal(403, "forbidden");
    const headers = { "Metadata-Flavor": "Google" };
    const entry = request.path.slice(MetadataPath.length);
    if (entry === "/service-accounts/default/token") {
      const answer = this.#issueToken();
      return { ...answer, headers: { ...answer.headers, ...headers } };
    }
    if (entry === "/service-accounts/default/email")
      return { status: 200, headers, text: this.workloadAccount.email };
    if (entry === "" || entry === "/") return { status: 200, headers };
    return { status: 404, headers };
  }
}
