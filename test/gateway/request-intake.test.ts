/**
 * Request intake on the real node:http path (Task 27; PRD v2.3 s14 bounded
 * parsing).
 *
 * - A multi-byte UTF-8 character split across two TCP chunks must reach the
 *   upstream intact (string concatenation of raw Buffer chunks corrupts it).
 * - An oversized body must be rejected with 413 as soon as the cap is crossed,
 *   without buffering the rest and without dispatching upstream.
 */

import { describe, it, expect } from 'vitest';
import { request as httpRequest } from 'node:http';
import { PassThrough } from 'node:stream';
import { createGateway } from '../../src/gateway/server.js';
import { readRequestBody } from '../../src/gateway/intake.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig } from '../../src/config/index.js';
import type { Transport, TransportRequest } from '../../src/providers/types.js';

const env = { ANTHROPIC_API_KEY: 'sk-ant-api03-envkey' } as NodeJS.ProcessEnv;

const anthropicOk = JSON.stringify({
  id: 'msg_ok',
  type: 'message',
  role: 'assistant',
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 1, output_tokens: 1 },
});

async function startGateway(maxBytes?: number) {
  const sent: TransportRequest[] = [];
  const transport: Transport = async (req) => {
    sent.push(req);
    return { status: 200, headers: { 'request-id': 'r' }, body: anthropicOk };
  };
  const gateway = createGateway({
    config: {
      ...defaultConfig(),
      server: { ...defaultConfig().server, port: 0 },
    },
    registry: buildProviderRegistry({ env }),
    transport,
    limits: maxBytes === undefined ? undefined : { maxBytes },
  });
  const { host, port } = await gateway.listen();
  return { gateway, host, port, sent };
}

/** POST `chunks` as separate writes; resolves with status and body. */
function postChunks(
  host: string,
  port: number,
  chunks: Buffer[],
  opts: { endAfterWrite?: boolean } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host,
        port,
        method: 'POST',
        path: '/v1/messages',
        headers: { 'content-type': 'application/json' },
      },
      (res) => {
        const parts: Buffer[] = [];
        const done = (): void =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(parts).toString('utf8'),
          });
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', done);
        // After a 413 the server resets the socket, so the response may finish
        // with 'close' (or an abort error) instead of 'end'.
        res.on('close', done);
        res.on('error', () => undefined);
      },
    );
    // Writes still in flight when the server resets the socket fail with
    // ECONNRESET or EPIPE; that is the expected outcome of an early 413.
    req.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ECONNRESET' && code !== 'EPIPE') {
        reject(err);
      }
    });
    let i = 0;
    const writeNext = (): void => {
      if (req.destroyed) {
        return;
      }
      if (i < chunks.length) {
        req.write(chunks[i++], () => setTimeout(writeNext, 5));
      } else if (opts.endAfterWrite !== false) {
        req.end();
      }
    };
    writeNext();
  });
}

describe('request intake on the listening server', () => {
  it('keeps a multi-byte character that is split across chunks intact', async () => {
    const { gateway, host, port, sent } = await startGateway();
    try {
      const text = 'price 10€ and \u{1F600} done';
      const body = Buffer.from(
        JSON.stringify({
          model: 'claude-sonnet-4-5',
          max_tokens: 16,
          messages: [{ role: 'user', content: text }],
        }),
        'utf8',
      );
      // Split inside the 3-byte euro sign (E2 82 AC).
      const euroAt = body.indexOf(Buffer.from('€', 'utf8'));
      const res = await postChunks(host, port, [
        body.subarray(0, euroAt + 1),
        body.subarray(euroAt + 1),
      ]);
      expect(res.status).toBe(200);
      expect(sent).toHaveLength(1);
      const upstream = JSON.parse(String(sent[0].body)) as {
        messages: Array<{ content: string }>;
      };
      expect(upstream.messages[0].content).toBe(text);
    } finally {
      gateway.close();
    }
  });

  it('rejects an oversized body with 413 before it ends and never dispatches', async () => {
    const { gateway, host, port, sent } = await startGateway(1024);
    try {
      // 4 KiB sent, then the request is left open: only an early rejection
      // (not one that waits for the end of the body) can answer it.
      const chunk = Buffer.alloc(1024, 0x61);
      const res = await postChunks(host, port, [chunk, chunk, chunk, chunk], {
        endAfterWrite: false,
      });
      expect(res.status).toBe(413);
      expect(res.body).toContain('exceeds 1024 bytes');
      expect(sent).toHaveLength(0);
    } finally {
      gateway.close();
    }
  });
});

describe('readRequestBody', () => {
  it('decodes chunks as one buffer', async () => {
    const stream = new PassThrough();
    const pending = readRequestBody(stream, 100);
    const euro = Buffer.from('€', 'utf8');
    stream.write(euro.subarray(0, 2));
    stream.end(euro.subarray(2));
    expect(await pending).toEqual({ ok: true, body: '€' });
  });

  it('stops at the cap and reports the limit', async () => {
    const stream = new PassThrough();
    const pending = readRequestBody(stream, 4);
    stream.write(Buffer.from('abcdef'));
    expect(await pending).toEqual({
      ok: false,
      reason: 'request body exceeds 4 bytes',
    });
  });

  it('rejects early on a declared content-length above the cap', async () => {
    const stream = new PassThrough();
    expect(await readRequestBody(stream, 4, '10')).toEqual({
      ok: false,
      reason: 'request body exceeds 4 bytes',
    });
  });
});

describe('readRequestBody error handling', () => {
  it('rejects on a stream error before the end', async () => {
    const stream = new PassThrough();
    const pending = readRequestBody(stream, 100);
    stream.destroy(new Error('socket reset'));
    await expect(pending).rejects.toThrow('socket reset');
  });

  it('swallows a stream error that arrives after an early rejection', async () => {
    const stream = new PassThrough();
    const pending = readRequestBody(stream, 2);
    stream.write(Buffer.from('abcd'));
    expect((await pending).ok).toBe(false);
    // Without a remaining listener this emit would throw.
    expect(() => stream.emit('error', new Error('late reset'))).not.toThrow();
  });
});
