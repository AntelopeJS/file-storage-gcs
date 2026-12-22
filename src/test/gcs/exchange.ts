import type { IncomingMessage, ServerResponse } from "node:http";

/** An answer the stand-in gives: a text, or chunks sent with backpressure. */
export interface Answer {
  status: number;
  headers?: Record<string, string>;
  text?: string;
  chunks?: Iterable<Buffer>;
}

/** A refusal, thrown from wherever the stand-in finds the reason for it. */
export class Refusal extends Error {
  constructor(
    readonly status: number,
    /** `Code` of the XML API or `reason` of the JSON API. */
    readonly code: string,
  ) {
    super(code);
  }
}

/** A request whose body has arrived in full. */
export interface Received {
  method: string;
  /** Path as sent, still percent-encoded. */
  path: string;
  /** Query as sent, without its question mark. */
  query: string;
  parameters: URLSearchParams;
  message: IncomingMessage;
  body: Buffer;
}

export function header(request: Received, name: string): string | undefined {
  return new Map(Object.entries(request.message.headersDistinct))
    .get(name)
    ?.join(",");
}

export function jsonAnswer(text: string, status = 200): Answer {
  return {
    status,
    headers: { "Content-Type": "application/json; charset=UTF-8" },
    text,
  };
}

/** @see https://cloud.google.com/storage/docs/json_api/v1/status-codes */
export function jsonRefusal({ status, code }: Refusal): Answer {
  const errors = [{ domain: "global", reason: code, message: code }];
  return jsonAnswer(
    JSON.stringify({ error: { errors, code: status, message: code } }),
    status,
  );
}

/** @see https://cloud.google.com/storage/docs/xml-api/reference-status */
export function xmlRefusal({ status, code }: Refusal): Answer {
  return {
    status,
    headers: { "Content-Type": "application/xml; charset=UTF-8" },
    text: `<?xml version='1.0' encoding='UTF-8'?><Error><Code>${code}</Code></Error>`,
  };
}

function drained(response: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const settle = () => {
      response.off("drain", settle).off("close", settle);
      resolve();
    };
    response.on("drain", settle).on("close", settle);
  });
}

/** Sends an answer and stops when the client goes away. */
export async function sendAnswer(
  response: ServerResponse,
  { status, headers = {}, text = "", chunks }: Answer,
  onChunk: (bytes: number) => void,
  isStalled = false,
): Promise<void> {
  if (!chunks) {
    response.writeHead(status, headers).end(text);
    return;
  }
  response.writeHead(status, headers);
  for (const chunk of chunks) {
    if (response.destroyed) return;
    onChunk(chunk.byteLength);
    if (!response.write(chunk)) await drained(response);
  }
  if (!isStalled) response.end();
}
