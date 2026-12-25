/** Task 142: a project's data regions also bind a later replay. */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { selectTurns } from '../../src/ops/replay/replay.js';
import { historyQuestions } from '../../src/ops/council-eval/eval.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aipp-replay-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const turn = (id: string, project?: string) =>
  JSON.stringify({
    id,
    sessionId: id,
    ...(project ? { project } : {}),
    success: true,
    provider: 'anthropic',
    content: {
      request: {
        max_tokens: 9000,
        tools: [{ name: 'Read' }],
        messages: [{ role: 'user', content: `Why does ${id} fail here?` }],
      },
      response: { content: [{ type: 'text', text: 'because' }] },
    },
  });

describe('turns of a project that may not be replayed', () => {
  const allowed = (project: string | undefined) => project !== 'client-x';

  it('are selected by neither replay-eval nor council-eval', async () => {
    const file = join(dir, 'history.jsonl');
    writeFileSync(
      file,
      [turn('a'), turn('b', 'client-x'), turn('c', 'other')].join('\n'),
    );
    const turns = await selectTurns(file, {
      limit: 10,
      seed: 1,
      mayReplay: allowed,
    });
    expect(turns.map((t) => t.id).sort()).toEqual(['a', 'c']);
    const asked: string[] = [];
    for await (const q of historyQuestions(file, allowed)) {
      asked.push(q.id);
    }
    expect(asked).toEqual(['a', 'c']);
  });
});
