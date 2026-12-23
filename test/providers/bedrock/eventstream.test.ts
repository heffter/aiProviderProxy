/**
 * AWS event stream framing (Task 107).
 */

import { describe, it, expect } from 'vitest';
import {
  crc32,
  encodeEventStreamMessage,
  EventStreamDecoder,
  EventStreamError,
  MAX_MESSAGE_BYTES,
} from '../../../src/providers/bedrock/eventstream.js';

const utf8 = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array) => new TextDecoder().decode(b);

function frame(payload: string, headers: Record<string, string> = {}) {
  return encodeEventStreamMessage(
    { ':message-type': 'event', ':event-type': 'chunk', ...headers },
    utf8(payload),
  );
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

describe('crc32', () => {
  it('matches the standard check value', () => {
    // The CRC-32 check value of the ASCII string "123456789".
    expect(crc32(utf8('123456789'))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array(0))).toBe(0);
  });
});

describe('EventStreamDecoder', () => {
  it('decodes a message with its headers and payload', () => {
    const [m] = new EventStreamDecoder().push(frame('{"bytes":"aGk="}'));
    expect(m.headers).toEqual({
      ':message-type': 'event',
      ':event-type': 'chunk',
    });
    expect(text(m.payload)).toBe('{"bytes":"aGk="}');
  });

  it('decodes a known frame byte for byte', () => {
    // A frame with no headers and the payload "hi", worked out by hand from
    // the format: total 18, headers 0, prelude CRC, "hi", message CRC.
    const bytes = new Uint8Array(18);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 18);
    view.setUint32(4, 0);
    view.setUint32(8, crc32(bytes, 0, 8));
    bytes.set(utf8('hi'), 12);
    view.setUint32(14, crc32(bytes, 0, 14));
    // The prelude of an 18-byte message without headers is a fixed value.
    expect(view.getUint32(8)).toBe(
      crc32(new Uint8Array([0, 0, 0, 18, 0, 0, 0, 0])),
    );
    const [m] = new EventStreamDecoder().push(bytes);
    expect(m.headers).toEqual({});
    expect(text(m.payload)).toBe('hi');
  });

  it('decodes several messages from one chunk', () => {
    const out = new EventStreamDecoder().push(
      concat(frame('one'), frame('two'), frame('three')),
    );
    expect(out.map((m) => text(m.payload))).toEqual(['one', 'two', 'three']);
  });

  it('waits for the rest of a message split across chunks', () => {
    const bytes = concat(frame('first'), frame('second'));
    const decoder = new EventStreamDecoder();
    const got: string[] = [];
    // One byte at a time: every possible split point.
    for (const byte of bytes) {
      for (const m of decoder.push(new Uint8Array([byte]))) {
        got.push(text(m.payload));
      }
    }
    expect(got).toEqual(['first', 'second']);
    expect(decoder.pendingBytes).toBe(0);
  });

  it('reports the bytes of an unfinished message', () => {
    const bytes = frame('cut short');
    const decoder = new EventStreamDecoder();
    expect(decoder.push(bytes.subarray(0, bytes.length - 3))).toEqual([]);
    expect(decoder.pendingBytes).toBe(bytes.length - 3);
  });

  it('rejects a corrupted payload', () => {
    const bytes = frame('payload');
    bytes[bytes.length - 6] ^= 0xff;
    expect(() => new EventStreamDecoder().push(bytes)).toThrow(
      /message checksum/,
    );
  });

  it('rejects a corrupted prelude before trusting its length', () => {
    const bytes = frame('payload');
    bytes[2] ^= 0x01; // the length field
    expect(() => new EventStreamDecoder().push(bytes)).toThrow(
      EventStreamError,
    );
    expect(() => new EventStreamDecoder().push(bytes)).toThrow(
      /prelude checksum/,
    );
  });

  it('rejects a length that no message can have', () => {
    const prelude = (total: number, headersLength: number) => {
      const bytes = new Uint8Array(12);
      const view = new DataView(bytes.buffer);
      view.setUint32(0, total);
      view.setUint32(4, headersLength);
      view.setUint32(8, crc32(bytes, 0, 8));
      return bytes;
    };
    expect(() => new EventStreamDecoder().push(prelude(8, 0))).toThrow(
      /impossible length/,
    );
    expect(() =>
      new EventStreamDecoder().push(prelude(MAX_MESSAGE_BYTES + 1, 0)),
    ).toThrow(/impossible length/);
    expect(() => new EventStreamDecoder().push(prelude(32, 30))).toThrow(
      /impossible length/,
    );
  });

  it('skips header values that are not strings', () => {
    // name "n" type 4 (integer), then name "s" type 7 (string) "v".
    const headerBytes = new Uint8Array([
      1, 0x6e, 4, 0, 0, 0, 42, 1, 0x62, 0, 1, 0x73, 7, 0, 1, 0x76,
    ]);
    const payload = utf8('p');
    const total = 12 + headerBytes.length + payload.length + 4;
    const bytes = new Uint8Array(total);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, total);
    view.setUint32(4, headerBytes.length);
    view.setUint32(8, crc32(bytes, 0, 8));
    bytes.set(headerBytes, 12);
    bytes.set(payload, 12 + headerBytes.length);
    view.setUint32(total - 4, crc32(bytes, 0, total - 4));
    const [m] = new EventStreamDecoder().push(bytes);
    expect(m.headers).toEqual({ s: 'v' });
    expect(text(m.payload)).toBe('p');
  });

  it('rejects an unknown header type and a header that overruns', () => {
    const build = (headerBytes: number[]) => {
      const total = 12 + headerBytes.length + 4;
      const bytes = new Uint8Array(total);
      const view = new DataView(bytes.buffer);
      view.setUint32(0, total);
      view.setUint32(4, headerBytes.length);
      view.setUint32(8, crc32(bytes, 0, 8));
      bytes.set(headerBytes, 12);
      view.setUint32(total - 4, crc32(bytes, 0, total - 4));
      return bytes;
    };
    expect(() => new EventStreamDecoder().push(build([1, 0x6e, 99]))).toThrow(
      /unknown event stream header type 99/,
    );
    expect(() =>
      new EventStreamDecoder().push(build([1, 0x6e, 7, 0, 50, 0x76])),
    ).toThrow(/runs past/);
  });
});
