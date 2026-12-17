#!/usr/bin/env node
/**
 * Provider proof (Task 88): send one fixed, non-session prompt to every API
 * provider through a running aipp gateway, on the Chat Completions and the
 * Anthropic Messages surface, and report what answered.
 *
 *   node scripts/provider-proof.mjs [--base http://127.0.0.1:4100]
 *        [--project aiProviderProxy] [--out proof.json] [--only <label>]
 *
 * The prompt is "Reply with exactly: OK": no session content leaves the
 * machine, so the check is safe on any provider. Each case states what is
 * expected (`ok`, or the refusal it must produce); the exit code is 0 only
 * when every case met its expectation. Which provider and model really served
 * a request is in the gateway's routing log (`routing-log.jsonl`), one line
 * per attempt. See docs/providers.md.
 *
 * Note: Node's fetch refuses some ports outright (the WHATWG "bad ports",
 * e.g. 4190), so run a second gateway on a port such as 4180.
 */
import { writeFileSync } from 'node:fs';

const PROMPT = 'Reply with exactly: OK';

/**
 * Cases: label, model as a client names it, and the expected outcome. The
 * models are the cheapest current ones per provider as of 2026-12-16.
 */
const CASES = [
  { label: 'google', model: 'gemini-3.5-flash', expect: 'ok' },
  { label: 'zai', model: 'glm-5-turbo', expect: 'ok' },
  { label: 'openrouter', model: 'openrouter/openai/gpt-5-mini', expect: 'ok' },
  { label: 'together', model: 'together/Qwen/Qwen3.5-9B', expect: 'ok' },
  { label: 'perplexity', model: 'perplexity/sonar', expect: 'ok' },
  { label: 'deepseek-flash (via together)', model: 'deepseek-flash', expect: 'ok' },
  { label: 'deepseek-v4-pro (via openrouter)', model: 'deepseek-v4-pro', expect: 'ok' },
  // The owner keeps DeepSeek's own API refused: it may train on content.
  { label: 'deepseek native', model: 'deepseek/deepseek-flash', expect: 403 },
  // grok-4.3: the cheapest current text model in xAI's list (2026-12-17).
  { label: 'xai', model: 'xai/grok-4.3', expect: 'ok' },
];

function option(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const base = option('base', 'http://127.0.0.1:4100');
const project = option('project', 'aiProviderProxy');
const out = option('out', undefined);
const only = option('only', undefined);
const token = process.env.AIPP_ACCESS_TOKEN;

const headers = {
  'content-type': 'application/json',
  // China-hosted providers (Z.ai) serve only allowlisted projects (Task 69).
  'x-aipp-project': project,
  ...(token ? { 'x-aipp-token': token } : {}),
};

async function waitForHealth() {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${base}/health`)).ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`no gateway answering at ${base}/health`);
}

async function call(model, surface) {
  const url = `${base}${surface === 'chat' ? '/v1/chat/completions' : '/v1/messages'}`;
  const started = Date.now();
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        max_tokens: 400,
        messages: [{ role: 'user', content: PROMPT }],
      }),
      signal: AbortSignal.timeout(120_000),
    });
    const text = await res.text();
    let json = {};
    try {
      json = JSON.parse(text);
    } catch {
      // not JSON
    }
    const reply =
      surface === 'chat'
        ? json.choices?.[0]?.message?.content
        : json.content
            ?.filter?.((b) => b.type === 'text')
            .map((b) => b.text)
            .join('');
    return {
      status: res.status,
      ms: Date.now() - started,
      reply: (reply ?? '').trim().slice(0, 60),
      transform: res.headers.get('x-aipp-transform') ?? undefined,
      error: res.ok ? undefined : String(json.error?.message ?? text).slice(0, 200),
    };
  } catch (e) {
    return { status: 'ERR', ms: Date.now() - started, error: e.cause?.code ?? e.message };
  }
}

function met(expect, row) {
  return expect === 'ok'
    ? row.status === 200 && /\bOK\b/i.test(row.reply ?? '')
    : row.status === expect;
}

await waitForHealth();
const results = [];
let failures = 0;
for (const c of CASES.filter((x) => !only || x.label.startsWith(only))) {
  for (const surface of ['chat', 'messages']) {
    const row = { label: c.label, model: c.model, surface, expect: c.expect, ...(await call(c.model, surface)) };
    row.met = met(c.expect, row);
    if (!row.met) failures += 1;
    results.push(row);
    console.log(
      [
        row.met ? 'PASS' : 'FAIL',
        String(row.status).padEnd(3),
        c.label.padEnd(34),
        surface.padEnd(8),
        c.model.padEnd(32),
        `${row.ms}ms`,
        row.reply ? `reply=${JSON.stringify(row.reply)}` : '',
        row.error ? `error=${row.error.slice(0, 120)}` : '',
      ].join(' '),
    );
  }
}
if (out) {
  writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), base, prompt: PROMPT, results }, null, 2));
}
console.log(failures === 0 ? 'all cases met their expectation' : `${failures} case(s) did not`);
process.exit(failures === 0 ? 0 : 1);
