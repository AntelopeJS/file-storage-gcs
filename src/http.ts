import http from "node:http";
import https from "node:https";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";

const MillisecondsPerSecond = 1000;
const MaxAttempts = 3;
const FirstBackoff = 250;
const FirstErrorStatus = 300;
const FirstServerErrorStatus = 500;
const RetryableClientStatuses = new Set([408, 429]);
const ErrorBodyLimit = 500;

/** The slowest upload a deadline allows for, in bytes per second. */
const SlowestUploadRate = 256 * 1024;

export interface HttpRequest {
  method: "DELETE" | "GET" | "PATCH" | "POST" | "PUT";
  /** Scheme, host and port, such as `https://storage.googleapis.com`. */
  origin: string;
  /** Percent-encoded path and query, sent as written. */
  path: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
}

/** An answer outside the 2xx range. */
export class HttpError extends Error {
  constructor(
    request: HttpRequest,
    readonly status: number,
    /** 1 for the first try; above 1, an earlier try may have taken effect. */
    readonly attempt: number,
    body: string,
  ) {
    super(
      `${request.method} ${request.origin}${request.path} answered ${status}: ${body.slice(0, ErrorBodyLimit)}`,
    );
    this.name = "HttpError";
  }
}

export function hasStatus(cause: unknown, status: number): cause is HttpError {
  return cause instanceof HttpError && cause.status === status;
}

function isRetryable(error: HttpError): boolean {
  return (
    RetryableClientStatuses.has(error.status) ||
    error.status >= FirstServerErrorStatus
  );
}

function backoff(attempt: number): number {
  const ceiling = FirstBackoff * 2 ** attempt;
  return ceiling / 2 + (Math.random() * ceiling) / 2;
}

function answerOf(
  outgoing: http.ClientRequest,
  body: HttpRequest["body"],
): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    outgoing.once("response", resolve);
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}

type Consumer<T> = (response: http.IncomingMessage) => Promise<T> | T;

/**
 * Sends requests over reused connections, each within a deadline.
 *
 * A request is tried at most three times: again after a network error, a
 * timeout, or a 408, 429 or 5xx answer, as Cloud Storage recommends. So every
 * request must be safe to repeat, through a precondition when it writes.
 *
 * @see https://cloud.google.com/storage/docs/retry-strategy
 */
export class HttpClient {
  readonly #plain = new http.Agent({ keepAlive: true });
  readonly #secure = new https.Agent({ keepAlive: true });
  readonly #timeout: number;

  /** @param timeout Seconds one try may take, plus the time its body needs */
  constructor(timeout: number) {
    this.#timeout = timeout * MillisecondsPerSecond;
  }

  /** Resolves to the whole body of a 2xx answer. */
  send(request: HttpRequest): Promise<string> {
    return this.#retry(request, text);
  }

  /**
   * Resolves to a 2xx answer whose body is not read yet. The body errors when
   * its reader waits and nothing arrives for one to two timeouts; a slow reader
   * may take any time.
   */
  open(request: HttpRequest): Promise<http.IncomingMessage> {
    return this.#retry(request, (response) => {
      let bytesWhenEmpty: number | undefined;
      const watch = setInterval(() => {
        const { bytesRead } = response.socket;
        if (response.readableLength > 0) bytesWhenEmpty = undefined;
        else if (bytesRead === bytesWhenEmpty)
          response.destroy(this.#timeoutError(request));
        else bytesWhenEmpty = bytesRead;
      }, this.#timeout);
      return response.once("close", () => clearInterval(watch));
    });
  }

  destroy(): void {
    this.#plain.destroy();
    this.#secure.destroy();
  }

  async #retry<T>(request: HttpRequest, consume: Consumer<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.#try(request, attempt, consume);
      } catch (error) {
        if (attempt === MaxAttempts) throw error;
        if (error instanceof HttpError && !isRetryable(error)) throw error;
        await delay(backoff(attempt));
      }
    }
  }

  async #try<T>(
    request: HttpRequest,
    attempt: number,
    consume: Consumer<T>,
  ): Promise<T> {
    const outgoing = this.#start(request);
    let expired: Error | undefined;
    const deadline = setTimeout(() => {
      expired = this.#timeoutError(request);
      outgoing.destroy(expired);
    }, this.#deadline(request));
    try {
      const response = await answerOf(outgoing, request.body);
      const status = response.statusCode ?? 0;
      if (status >= FirstErrorStatus)
        throw new HttpError(request, status, attempt, await text(response));
      return await consume(response);
    } catch (error) {
      throw expired ?? error;
    } finally {
      clearTimeout(deadline);
    }
  }

  #start({ method, origin, path, headers }: HttpRequest): http.ClientRequest {
    return origin.startsWith("http:")
      ? http.request(origin, {
          method,
          path,
          agent: this.#plain,
          ...withHeaders(headers),
        })
      : https.request(origin, {
          method,
          path,
          agent: this.#secure,
          ...withHeaders(headers),
        });
  }

  #deadline({ body }: HttpRequest): number {
    const uploadTime = (body?.length ?? 0) / SlowestUploadRate;
    return this.#timeout + uploadTime * MillisecondsPerSecond;
  }

  #timeoutError({ method, origin, path }: HttpRequest): Error {
    return new Error(
      `${method} ${origin}${path} timed out: no answer for ${this.#timeout / MillisecondsPerSecond} seconds`,
    );
  }
}

function withHeaders(headers: HttpRequest["headers"]): http.RequestOptions {
  return headers ? { headers } : {};
}
