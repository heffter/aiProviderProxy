/** Local desktop notifications (Task 116). */

import { describe, it, expect } from 'vitest';
import {
  cleanText,
  createDesktopNotifier,
  MACOS_SCRIPT_LINES,
  MAX_BODY_CHARS,
  MAX_TITLE_CHARS,
  notifyCommand,
  WINDOWS_APP_ID,
  WINDOWS_TOAST_SCRIPT,
  type NotifyCommand,
} from '../../src/ops/notify/desktop.js';
import { thresholdNotification } from '../../src/ops/subscription/forecast.js';

/** Text that would do harm if it ever became part of a command. */
const HOSTILE =
  '"; Remove-Item C:\\ -Recurse; $(calc) `whoami` \' & | <toast> </text> --help -e \'do shell script "x"\'';

describe('cleanText', () => {
  it('makes one printable line', () => {
    expect(cleanText('a\r\nb\tc\u0000d\u001b[31m  e', 80)).toBe(
      'a b c d [31m e',
    );
    expect(cleanText('   ', 80)).toBe('');
  });

  it('cuts long text and says so', () => {
    const cut = cleanText('x'.repeat(100), 20);
    expect(cut).toHaveLength(20);
    expect(cut.endsWith('...')).toBe(true);
    expect(cleanText('x'.repeat(20), 20)).toBe('x'.repeat(20));
  });
});

describe('notifyCommand on Windows', () => {
  const command = notifyCommand(
    'win32',
    { title: HOSTILE, body: HOSTILE },
    { SystemRoot: 'C:\\Windows' },
  );

  it('starts Windows PowerShell 5.1 by its full path, without a profile', () => {
    expect(command.command).toMatch(
      /^C:\\Windows[\\/]System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/,
    );
    expect(command.args.slice(0, 3)).toEqual([
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
    ]);
  });

  it('runs a constant script that does not contain the text', () => {
    const script = Buffer.from(command.args[3], 'base64').toString('utf16le');
    expect(script).toBe(WINDOWS_TOAST_SCRIPT);
    // The same script whatever the text is.
    const other = notifyCommand('win32', { title: 'a', body: 'b' }, {});
    expect(other.args[3]).toBe(command.args[3]);
    expect(command.args.join(' ')).not.toContain('Remove-Item');
  });

  it('hands the text over in the environment, and the script escapes it for XML', () => {
    expect(command.env?.AIPP_NOTIFY_TITLE).toBe(
      cleanText(HOSTILE, MAX_TITLE_CHARS),
    );
    expect(command.env?.AIPP_NOTIFY_BODY).toBe(
      cleanText(HOSTILE, MAX_BODY_CHARS),
    );
    expect(command.env?.AIPP_NOTIFY_APPID).toBe(WINDOWS_APP_ID);
    expect(WINDOWS_TOAST_SCRIPT).toContain(
      '[System.Security.SecurityElement]::Escape($env:AIPP_NOTIFY_TITLE)',
    );
    expect(WINDOWS_TOAST_SCRIPT).toContain(
      '[System.Security.SecurityElement]::Escape($env:AIPP_NOTIFY_BODY)',
    );
    // The text is read from the environment only inside Escape().
    expect(
      WINDOWS_TOAST_SCRIPT.match(/\$env:AIPP_NOTIFY_(TITLE|BODY)/g),
    ).toHaveLength(2);
  });

  it('falls back to the search path when the system directory is unknown', () => {
    expect(notifyCommand('win32', { title: 'a', body: 'b' }, {}).command).toBe(
      'powershell.exe',
    );
  });
});

describe('notifyCommand on macOS', () => {
  it('passes the text as arguments to a constant script', () => {
    const command = notifyCommand('darwin', { title: HOSTILE, body: 'b' });
    expect(command.command).toBe('/usr/bin/osascript');
    expect(command.env).toBeUndefined();
    const scriptArgs = MACOS_SCRIPT_LINES.flatMap((line) => ['-e', line]);
    expect(command.args.slice(0, scriptArgs.length)).toEqual(scriptArgs);
    expect(command.args.slice(scriptArgs.length)).toEqual([
      cleanText(HOSTILE, MAX_TITLE_CHARS),
      'b',
    ]);
    // The script reads its text from argv and names none itself.
    expect(MACOS_SCRIPT_LINES.join('\n')).toContain('item 1 of argv');
    expect(MACOS_SCRIPT_LINES.join('\n')).not.toContain('"');
  });
});

describe('notifyCommand elsewhere', () => {
  it('uses notify-send and ends its options before the text', () => {
    const command = notifyCommand('linux', {
      title: '--help',
      body: '-u critical',
    });
    expect(command.command).toBe('notify-send');
    expect(command.args).toEqual([
      '--app-name=aipp',
      '--',
      '--help',
      '-u critical',
    ]);
  });
});

describe('createDesktopNotifier', () => {
  const recorder = (outcome: Error | null | 'throw') => {
    const started: Array<{ command: NotifyCommand; timeoutMs: number }> = [];
    const warnings: string[] = [];
    const notify = createDesktopNotifier({
      timeoutMs: 15_000,
      warn: (m) => warnings.push(m),
      platform: 'linux',
      run: (command, timeoutMs, done) => {
        started.push({ command, timeoutMs });
        if (outcome === 'throw') {
          throw new Error('spawn notify-send ENOENT');
        }
        done(outcome);
      },
    });
    return { notify, started, warnings };
  };

  it('starts the program with the timeout and says nothing on success', () => {
    const r = recorder(null);
    r.notify({ title: 't', body: 'b' });
    expect(r.started).toHaveLength(1);
    expect(r.started[0].timeoutMs).toBe(15_000);
    expect(r.started[0].command.command).toBe('notify-send');
    expect(r.warnings).toEqual([]);
  });

  it('reports the first failure and no later one', () => {
    const r = recorder(new Error('Command failed: notify-send\nmore detail'));
    r.notify({ title: 't', body: 'b' });
    r.notify({ title: 't', body: 'b' });
    expect(r.started).toHaveLength(2);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain('desktop notification could not be shown');
    expect(r.warnings[0]).toContain('Command failed: notify-send');
    expect(r.warnings[0]).not.toContain('\n');
  });

  it('never throws when the program cannot be started', () => {
    const r = recorder('throw');
    expect(() => r.notify({ title: 't', body: 'b' })).not.toThrow();
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain('ENOENT');
  });
});

describe('thresholdNotification', () => {
  const NOW = Date.parse('2026-12-23T12:00:00Z');
  const D = 86_400_000;

  it('says the reading, the reset and that the window runs out', () => {
    expect(
      thresholdNotification(
        {
          window: '7d',
          threshold: 80,
          utilization: 0.91,
          resetsAt: NOW + 3 * D,
        },
        NOW,
      ),
    ).toEqual({
      title: 'aipp: Claude 7d window at 91%',
      body: 'Past the 80% mark. Resets in 3d 0h. At this pace it runs out in about 16h 37m.',
    });
  });

  it('says where a window that holds is heading', () => {
    const n = thresholdNotification(
      {
        window: '5h',
        threshold: 80,
        utilization: 0.82,
        resetsAt: NOW + 30 * 60_000,
      },
      NOW,
    );
    expect(n.body).toBe(
      'Past the 80% mark. Resets in 30m. Projected at about 90% at reset.',
    );
  });

  it('names another plan by its provider and says when a window is used up', () => {
    const n = thresholdNotification(
      {
        provider: 'openai',
        window: '5h',
        threshold: 95,
        utilization: 1,
        resetsAt: NOW + 3_600_000,
      },
      NOW,
    );
    expect(n.title).toBe('aipp: openai 5h window at 100%');
    expect(n.body).toBe('Past the 95% mark. Resets in 1h 0m. It is used up.');
  });

  it('leaves out what it does not know', () => {
    expect(
      thresholdNotification(
        {
          provider: 'anthropic',
          window: 'odd',
          threshold: 80,
          utilization: 0.85,
        },
        NOW,
      ),
    ).toEqual({
      title: 'aipp: Claude odd window at 85%',
      body: 'Past the 80% mark.',
    });
  });
});
