/**
 * Bounded request-body intake for the node:http listener (Task 27; PRD v2.3
 * s14, NFR-SEC-008).
 *
 * Chunks are kept as Buffers and decoded once, so a multi-byte UTF-8 character
 * split across TCP chunks is not corrupted. The byte cap is enforced while the
 * body streams in: reading stops as soon as the cap is crossed (or when the
 * declared Content-Length already exceeds it), so an oversized request is never
 * fully buffered.
 */

import type { Readable } from 'node:stream';

/** Outcome of reading a request body. */
export type BodyReadResult =
  { ok: true; body: string } | { ok: false; reason: string };

/**
 * Read `stream` into a UTF-8 string, giving up once more than `maxBytes` bytes
 * have arrived. `contentLength` is the request's declared Content-Length header,
 * checked before any data is read. On rejection the stream's data listener is
 * removed and the stream is paused; the caller decides how to close the socket.
 */
export function readRequestBody(
  stream: Readable,
  maxBytes: number,
  contentLength?: string,
): Promise<BodyReadResult> {
  const tooLarge: BodyReadResult = {
    ok: false,
    reason: `request body exceeds ${maxBytes} bytes`,
  };
  const declared = contentLength === undefined ? NaN : Number(contentLength);
  if (Number.isFinite(declared) && declared > maxBytes) {
    return Promise.resolve(tooLarge);
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    let settled = false;
    // The error listener stays attached after settling: a socket error that
    // arrives after an early 413 must not become an unhandled 'error' event.
    const cleanup = (): void => {
      settled = true;
      stream.off('data', onData);
      stream.off('end', onEnd);
    };
    const onData = (chunk: Buffer | string): void => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      received += buf.length;
      if (received > maxBytes) {
        cleanup();
        stream.pause();
        resolve(tooLarge);
        return;
      }
      chunks.push(buf);
    };
    const onEnd = (): void => {
      cleanup();
      resolve({ ok: true, body: Buffer.concat(chunks).toString('utf8') });
    };
    const onError = (err: Error): void => {
      if (settled) {
        return;
      }
      cleanup();
      reject(err);
    };
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
  });
}
