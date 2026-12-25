/** Task 143: the small databases follow the logs' retention. */

import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { TracesSink } from '../../src/ops/trackers/traces-sink.js';
import { SessionsSink } from '../../src/ops/trackers/sessions-sink.js';
import { MeshStore } from '../../src/ops/mesh/index.js';
import {
  launchdPlist,
  windowsScheduledTask,
} from '../../src/ops/service/templates.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';

const OLD = '2026-01-01T00:00:00.000Z';
const NEW = '2026-12-01T00:00:00.000Z';
const CUT = Date.parse('2026-06-01T00:00:00.000Z');

const event = (id: string, at: string) =>
  ({
    eventId: id,
    logicalRequestId: id,
    attemptId: id,
    sessionId: id,
    provider: 'p',
    nativeModel: 'm',
    outcome: 'success',
    timestampStarted: at,
    timestampCompleted: at,
    inputTokens: 1,
    outputTokens: 1,
  }) as unknown as CanonicalUsageEvent;

const count = (db: Database.Database, table: string): number =>
  (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

describe('prune', () => {
  it('removes old traces and sessions only', () => {
    const traces = new Database(':memory:');
    const sessions = new Database(':memory:');
    const t = new TracesSink({ database: traces });
    const s = new SessionsSink({ database: sessions });
    for (const e of [event('old', OLD), event('new', NEW)]) {
      t.onAttemptFinal(e);
      s.onLogicalRequestFinal(e);
    }
    t.prune(CUT);
    s.prune(CUT);
    expect(count(traces, 'traces')).toBe(1);
    expect(count(sessions, 'sessions')).toBe(1);
  });

  it('keeps knowledge a user stored, however old', () => {
    const db = new Database(':memory:');
    const mesh = new MeshStore({ database: db, now: () => Date.parse(OLD) });
    mesh.captureAtom({ kind: 'fact', content: { a: 1 } });
    mesh.captureEpisode({
      model: 'm',
      outcome: 'success',
      inputTokens: 1,
      outputTokens: 1,
    });
    mesh.prune(CUT);
    expect(count(db, 'knowledge_atoms')).toBe(1);
    expect(count(db, 'episodic_events')).toBe(0);
  });
});

describe('service templates', () => {
  const input = { nodePath: 'C:\\a & b\\node.exe', cliPath: '/x/<cli>.js' };

  it('are valid XML whatever the paths hold', () => {
    for (const text of [windowsScheduledTask(input), launchdPlist(input)]) {
      expect(text).toContain('a &amp; b');
      expect(text).toContain('&lt;cli&gt;');
    }
  });

  it('do not let Windows end the task after three days or on battery', () => {
    const text = windowsScheduledTask(input);
    expect(text).toContain('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>');
    expect(text).toContain(
      '<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    );
  });
});
