/**
 * Socket-level egress guard (Task 30; PRD v2.3 section 14).
 *
 * The base-URL check at config load only sees strings. These tests prove the
 * guard also holds at connect time: a hostname that resolves to a private or
 * metadata address is refused even though its name looks public (DNS
 * rebinding), literal private IPs in any spelling are refused, redirects are
 * never followed, and an explicitly allowlisted local service still works.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { LookupAddress } from 'node:dns';
import {
  EgressBlockedError,
  buildEgressPolicy,
  createEgressFetch,
  createGuardedLookup,
  isBlockedAddress,
  type LookupFn,
} from '../../src/net/egress.js';
import { isPrivateHost } from '../../src/config/ssrf.js';
import { createHttpTransport } from '../../src/gateway/transport.js';
import {
  classifyConnectionError,
  timedOutAfterSend,
} from '../../src/providers/errors.js';

/** A resolver stub that answers from a table, one entry list per call. */
function stubResolver(table: Record<string, string[][]>): {
  lookup: LookupFn;
  calls: string[];
} {
  const calls: string[] = [];
  const counters = new Map<string, number>();
  const lookup: LookupFn = (hostname, options, callback) => {
    calls.push(hostname);
    const answers = table[hostname];
    if (!answers) {
      const err = Object.assign(new Error(`ENOTFOUND ${hostname}`), {
        code: 'ENOTFOUND',
      });
      callback(err, []);
      return;
    }
    const n = counters.get(hostname) ?? 0;
    counters.set(hostname, n + 1);
    const ips = answers[Math.min(n, answers.length - 1)];
    const all: LookupAddress[] = ips.map((address) => ({
      address,
      family: address.includes(':') ? 6 : 4,
    }));
    if (options.all) {
      callback(null, all);
    } else {
      callback(null, all[0].address, all[0].family);
    }
  };
  return { lookup, calls };
}

/** Promisified guarded lookup returning every address. */
function resolveAll(lookup: LookupFn, host: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    lookup(host, { all: true }, (err, addresses) => {
      if (err) {
        reject(err);
        return;
      }
      resolve((addresses as LookupAddress[]).map((a) => a.address));
    });
  });
}

describe('isBlockedAddress', () => {
  it.each([
    '127.0.0.1',
    '127.255.255.254',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '100.127.255.255',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fd00::1',
    'fc00::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:a9fe:a9fe',
    '64:ff9b::a9fe:a9fe',
    '[::1]',
    // Task 54.9: tunnelling and translation ranges that can reach IPv4.
    '64:ff9b:1::7f00:1', // local-use NAT64 (RFC 8215)
    '2002:7f00:1::', // 6to4 carrying 127.0.0.1
    '2001:0:4136:e378::1', // Teredo
    '::ffff:0:7f00:1', // IPv4-translated (RFC 2765)
    'fec0::1', // deprecated site-local
  ])('blocks %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each([
    '1.1.1.1',
    '8.8.8.8',
    '160.79.104.10',
    '100.63.255.255',
    '100.128.0.0',
    '172.15.255.255',
    '172.32.0.0',
    '2606:4700::1111',
    '::ffff:1.1.1.1',
    '64:ff9b::808:808',
  ])('allows public %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(false);
  });
});

describe('isPrivateHost (config-time check)', () => {
  it('catches spellings the URL parser normalizes', () => {
    // WHATWG URL turns decimal and hex IPv4 into dotted quads, and IPv4-mapped
    // IPv6 into hex groups; the check must see through all of them.
    for (const raw of [
      'http://2130706433/',
      'http://0x7f.1/',
      'http://0177.0.0.1/',
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:169.254.169.254]/',
      'http://100.64.0.1/',
    ]) {
      expect(isPrivateHost(new URL(raw).hostname), raw).toBe(true);
    }
  });

  it('does not flag public names that merely start with fd/fc/fe80', () => {
    expect(isPrivateHost('fdroid.org')).toBe(false);
    expect(isPrivateHost('fcbarcelona.com')).toBe(false);
    expect(isPrivateHost('fe80cafe.example')).toBe(false);
  });

  it('still flags local names', () => {
    expect(isPrivateHost('localhost')).toBe(true);
    expect(isPrivateHost('api.localhost')).toBe(true);
    expect(isPrivateHost('printer.local')).toBe(true);
    expect(isPrivateHost('metadata.google.internal')).toBe(true);
  });
});

describe('createGuardedLookup', () => {
  it('rejects a name whose answer contains any private address', async () => {
    const { lookup } = stubResolver({
      'mixed.test': [['1.1.1.1', '169.254.169.254']],
    });
    await expect(
      resolveAll(createGuardedLookup(lookup), 'mixed.test'),
    ).rejects.toBeInstanceOf(EgressBlockedError);
  });

  it('validates every resolution: public first, private on rebind', async () => {
    const { lookup } = stubResolver({
      'rebind.test': [['93.184.216.34'], ['127.0.0.1']],
    });
    const guarded = createGuardedLookup(lookup);
    await expect(resolveAll(guarded, 'rebind.test')).resolves.toEqual([
      '93.184.216.34',
    ]);
    await expect(resolveAll(guarded, 'rebind.test')).rejects.toBeInstanceOf(
      EgressBlockedError,
    );
  });

  it('answers single-address callers too', async () => {
    const { lookup } = stubResolver({ 'ok.test': [['1.1.1.1']] });
    const address = await new Promise<string>((resolve, reject) => {
      createGuardedLookup(lookup)('ok.test', {}, (err, addr) =>
        err ? reject(err) : resolve(addr as string),
      );
    });
    expect(address).toBe('1.1.1.1');
  });
});

describe('egress fetch against a local server', () => {
  let server: Server;
  let port: number;
  const hits: string[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      hits.push(req.url ?? '');
      if (req.url === '/redirect') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('blocks a public-looking name that resolves to loopback', async () => {
    const { lookup } = stubResolver({ 'api.rebind.test': [['127.0.0.1']] });
    const fetch = createEgressFetch(buildEgressPolicy([]), { lookup });
    const before = hits.length;
    await expect(
      fetch(`http://api.rebind.test:${port}/v1`, { method: 'GET' }),
    ).rejects.toThrow(/egress blocked|fetch failed/);
    expect(hits.length).toBe(before); // nothing reached the server
  });

  it('blocks through the real system resolver (localhost)', async () => {
    // No stub: exercises the lookup signature Node's net.connect really uses
    // (autoSelectFamily asks for all addresses). The refusal must come from
    // the guard, not from a closed port.
    const fetch = createEgressFetch(buildEgressPolicy([]));
    const err = await fetch('http://localhost:39999/x', { method: 'GET' }).then(
      () => undefined,
      (e: unknown) => e as Error & { cause?: unknown },
    );
    expect(String(err?.cause)).toMatch(/egress blocked/);
  });

  it('blocks a name that resolves to the metadata address', async () => {
    const { lookup } = stubResolver({ 'meta.test': [['169.254.169.254']] });
    const fetch = createEgressFetch(buildEgressPolicy([]), { lookup });
    const err = await fetch('http://meta.test/latest', { method: 'GET' }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeDefined();
    expect(String((err as Error).cause ?? err)).toMatch(/egress blocked/);
  });

  it('blocks literal private IPs in decimal and mapped-IPv6 spellings', async () => {
    const fetch = createEgressFetch(buildEgressPolicy([]));
    const before = hits.length;
    for (const url of [
      `http://127.0.0.1:${port}/a`,
      `http://2130706433:${port}/b`,
      `http://[::ffff:127.0.0.1]:${port}/c`,
    ]) {
      await expect(fetch(url, { method: 'GET' }), url).rejects.toThrow();
    }
    expect(hits.length).toBe(before);
  });

  it('lets an allowlisted local service through', async () => {
    const fetch = createEgressFetch(
      buildEgressPolicy([`http://127.0.0.1:${port}`]),
    );
    const res = await fetch(`http://127.0.0.1:${port}/ok`, { method: 'GET' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('allowlists only the exact origin, not other ports on the host', async () => {
    const fetch = createEgressFetch(buildEgressPolicy(['http://127.0.0.1:1']));
    await expect(
      fetch(`http://127.0.0.1:${port}/ok`, { method: 'GET' }),
    ).rejects.toThrow();
  });

  it('never allowlists a public-looking name, even if listed', async () => {
    // A configured public hostname must not become a rebinding bypass.
    const { lookup } = stubResolver({ 'evil.test': [['127.0.0.1']] });
    const fetch = createEgressFetch(
      buildEgressPolicy([`http://evil.test:${port}`]),
      { lookup },
    );
    await expect(
      fetch(`http://evil.test:${port}/ok`, { method: 'GET' }),
    ).rejects.toThrow();
  });

  it('does not follow a redirect to a private address', async () => {
    const fetch = createEgressFetch(
      buildEgressPolicy([`http://127.0.0.1:${port}`]),
    );
    const before = hits.length;
    const res = await fetch(`http://127.0.0.1:${port}/redirect`, {
      method: 'GET',
    });
    expect(res.status).toBe(302);
    expect(hits.slice(before)).toEqual(['/redirect']);
  });

  it('turns an upstream redirect into an error at the transport', async () => {
    const transport = createHttpTransport(
      createEgressFetch(buildEgressPolicy([`http://127.0.0.1:${port}`])),
    );
    const res = await transport({
      url: `http://127.0.0.1:${port}/redirect`,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(502);
    expect(res.body).toMatch(/redirect/);
    expect(res.headers.location).toBeUndefined();
  });
});

describe('egress timeouts against a slow local server (Task 104)', () => {
  let server: Server;
  let port: number;

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === '/slow-headers') {
        // Headers only after 2.5 s. undici checks its header and body
        // timers about twice a second, so a timeout fires up to a second
        // late; the delays here leave room for that.
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('late');
        }, 2500);
        return;
      }
      if (req.url === '/stalls') {
        // One chunk, then silence.
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: first\n\n');
        setTimeout(() => res.end(), 4000);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  const egress = () =>
    createEgressFetch(buildEgressPolicy([`http://127.0.0.1:${port}`]));

  /** The error code at the bottom of a fetch failure's cause chain. */
  function codeOf(error: unknown): string | undefined {
    let current = error as { code?: string; cause?: unknown } | undefined;
    let code: string | undefined;
    for (let depth = 0; depth < 5 && current; depth += 1) {
      code = current.code ?? code;
      current = current.cause as typeof current;
    }
    return code;
  }

  it('gives up when the headers do not arrive in headersMs', async () => {
    const error = await egress()(`http://127.0.0.1:${port}/slow-headers`, {
      method: 'GET',
      timeouts: { headersMs: 200 },
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(codeOf(error)).toBe('UND_ERR_HEADERS_TIMEOUT');
    expect(classifyConnectionError(error)).toBe('provider_timeout');
    // The request had been sent: this timeout must not be retried.
    expect(timedOutAfterSend('provider_timeout', error)).toBe(true);
  });

  it('waits for the same headers when the timeout allows it', async () => {
    const res = await egress()(`http://127.0.0.1:${port}/slow-headers`, {
      method: 'GET',
      timeouts: { headersMs: 10_000 },
    });
    expect(await res.text()).toBe('late');
  });

  it('gives up when the body goes silent for bodyMs', async () => {
    const res = await egress()(`http://127.0.0.1:${port}/stalls`, {
      method: 'GET',
      timeouts: { bodyMs: 200 },
    });
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe('data: first\n\n');
    const error = await reader.read().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(codeOf(error)).toBe('UND_ERR_BODY_TIMEOUT');
    expect(classifyConnectionError(error)).toBe('provider_timeout');
  });

  it('keeps separate timeouts for separate requests of one fetch', async () => {
    // One egress fetch, two timeout sets: the patient request must not
    // inherit the impatient one's dispatcher.
    const fetch = egress();
    const url = `http://127.0.0.1:${port}/slow-headers`;
    const [impatient, patient] = await Promise.allSettled([
      fetch(url, { method: 'GET', timeouts: { headersMs: 200 } }),
      fetch(url, { method: 'GET', timeouts: { headersMs: 10_000 } }),
    ]);
    expect(impatient.status).toBe('rejected');
    expect(patient.status).toBe('fulfilled');
  });
});
