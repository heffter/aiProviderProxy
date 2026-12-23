/**
 * The AWS event stream wire format (`application/vnd.amazon.eventstream`),
 * decoded without the AWS SDK (Task 107).
 *
 * Bedrock's `InvokeModelWithResponseStream` does not answer with
 * server-sent events. It answers with binary messages, each framed as:
 *
 * ```
 * total length   u32 big-endian   whole message, the lengths and CRCs included
 * headers length u32 big-endian
 * prelude CRC    u32              CRC-32 of the 8 bytes before it
 * headers        `headers length` bytes
 * payload        the rest
 * message CRC    u32              CRC-32 of everything before it
 * ```
 *
 * A header is a one-byte name length, the name, a one-byte value type, and a
 * value whose encoding depends on the type. Bedrock uses string headers
 * only (`:message-type`, `:event-type`, `:exception-type`,
 * `:content-type`); the other types are skipped by their length.
 *
 * Both CRCs are checked. A stream that fails a check is not relayed in
 * part: the decoder throws, and the gateway reports a failed stream.
 */

/** One decoded message. */
export interface EventStreamMessage {
  /** String-valued headers by name; other value types are left out. */
  headers: Record<string, string>;
  payload: Uint8Array;
}

/** A message that breaks the framing rules or fails a checksum. */
export class EventStreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EventStreamError';
  }
}

/** Lengths and CRCs around the headers and payload, in bytes. */
const PRELUDE_BYTES = 12;
const TRAILER_BYTES = 4;
const MIN_MESSAGE_BYTES = PRELUDE_BYTES + TRAILER_BYTES;

/**
 * The largest message accepted (16 MiB). AWS documents 16 MB as the limit
 * of a single event stream message; a larger length is a corrupt prelude,
 * and without the bound it would make the decoder buffer without end.
 */
export const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 (IEEE 802.3, the zlib one) of a byte range. */
export function crc32(
  bytes: Uint8Array,
  start = 0,
  end = bytes.length,
): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** Bytes a header value of each fixed-size type takes; absent = variable. */
const FIXED_VALUE_BYTES: Readonly<Record<number, number>> = {
  0: 0, // boolean true
  1: 0, // boolean false
  2: 1, // byte
  3: 2, // short
  4: 4, // integer
  5: 8, // long
  8: 8, // timestamp
  9: 16, // uuid
};
const TYPE_BYTES = 6;
const TYPE_STRING = 7;

function parseHeaders(
  view: DataView,
  bytes: Uint8Array,
): Record<string, string> {
  const headers: Record<string, string> = {};
  const text = new TextDecoder();
  let at = 0;
  const need = (n: number): void => {
    if (at + n > bytes.length) {
      throw new EventStreamError('event stream header runs past its block');
    }
  };
  while (at < bytes.length) {
    need(1);
    const nameLength = bytes[at];
    at += 1;
    need(nameLength + 1);
    const name = text.decode(bytes.subarray(at, at + nameLength));
    at += nameLength;
    const type = bytes[at];
    at += 1;
    if (type === TYPE_STRING || type === TYPE_BYTES) {
      need(2);
      const valueLength = view.getUint16(at);
      at += 2;
      need(valueLength);
      if (type === TYPE_STRING) {
        headers[name] = text.decode(bytes.subarray(at, at + valueLength));
      }
      at += valueLength;
      continue;
    }
    const fixed = FIXED_VALUE_BYTES[type];
    if (fixed === undefined) {
      throw new EventStreamError(`unknown event stream header type ${type}`);
    }
    need(fixed);
    at += fixed;
  }
  return headers;
}

/**
 * Incremental decoder: feed it chunks as they arrive, get the messages that
 * are complete. Bytes of an unfinished message are kept for the next chunk.
 */
export class EventStreamDecoder {
  private buffer: Uint8Array = new Uint8Array(0);

  /** Decode every message completed by `chunk`. */
  push(chunk: Uint8Array): EventStreamMessage[] {
    if (this.buffer.length === 0) {
      this.buffer = chunk;
    } else {
      const joined = new Uint8Array(this.buffer.length + chunk.length);
      joined.set(this.buffer);
      joined.set(chunk, this.buffer.length);
      this.buffer = joined;
    }
    const out: EventStreamMessage[] = [];
    let at = 0;
    while (this.buffer.length - at >= PRELUDE_BYTES) {
      const view = new DataView(
        this.buffer.buffer,
        this.buffer.byteOffset + at,
        this.buffer.length - at,
      );
      const total = view.getUint32(0);
      const headersLength = view.getUint32(4);
      if (crc32(this.buffer, at, at + 8) !== view.getUint32(8)) {
        throw new EventStreamError('event stream prelude checksum mismatch');
      }
      if (
        total < MIN_MESSAGE_BYTES ||
        total > MAX_MESSAGE_BYTES ||
        headersLength > total - MIN_MESSAGE_BYTES
      ) {
        throw new EventStreamError(
          `event stream message has an impossible length (${total})`,
        );
      }
      if (this.buffer.length - at < total) {
        break; // the rest of this message has not arrived
      }
      const end = at + total;
      if (
        crc32(this.buffer, at, end - TRAILER_BYTES) !==
        view.getUint32(total - TRAILER_BYTES)
      ) {
        throw new EventStreamError('event stream message checksum mismatch');
      }
      const headerBytes = this.buffer.subarray(
        at + PRELUDE_BYTES,
        at + PRELUDE_BYTES + headersLength,
      );
      out.push({
        headers: parseHeaders(
          new DataView(
            headerBytes.buffer,
            headerBytes.byteOffset,
            headerBytes.length,
          ),
          headerBytes,
        ),
        payload: this.buffer.slice(
          at + PRELUDE_BYTES + headersLength,
          end - TRAILER_BYTES,
        ),
      });
      at = end;
    }
    this.buffer = at === 0 ? this.buffer : this.buffer.slice(at);
    return out;
  }

  /** Bytes of a message that has not been completed. */
  get pendingBytes(): number {
    return this.buffer.length;
  }
}

/**
 * Encode one message. The gateway never sends event streams; this exists so
 * tests build real frames instead of hand-written byte arrays, and it is the
 * decoder's inverse for string headers.
 */
export function encodeEventStreamMessage(
  headers: Readonly<Record<string, string>>,
  payload: Uint8Array,
): Uint8Array {
  const text = new TextEncoder();
  const parts: Uint8Array[] = [];
  for (const [name, value] of Object.entries(headers)) {
    const n = text.encode(name);
    const v = text.encode(value);
    const part = new Uint8Array(1 + n.length + 1 + 2 + v.length);
    part[0] = n.length;
    part.set(n, 1);
    part[1 + n.length] = TYPE_STRING;
    new DataView(part.buffer).setUint16(2 + n.length, v.length);
    part.set(v, 4 + n.length);
    parts.push(part);
  }
  const headersLength = parts.reduce((sum, p) => sum + p.length, 0);
  const total = PRELUDE_BYTES + headersLength + payload.length + TRAILER_BYTES;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, total);
  view.setUint32(4, headersLength);
  view.setUint32(8, crc32(out, 0, 8));
  let at = PRELUDE_BYTES;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  out.set(payload, at);
  view.setUint32(total - TRAILER_BYTES, crc32(out, 0, total - TRAILER_BYTES));
  return out;
}
