/**
 * A notification on the desktop of the machine the gateway runs on
 * (Task 116). Local only: it starts a program that ships with the
 * operating system and sends nothing over the network.
 *
 * | Platform | Program                                                    |
 * | -------- | ---------------------------------------------------------- |
 * | Windows  | Windows PowerShell 5.1 and the system's toast notifications |
 * | macOS    | `osascript` (`display notification`)                       |
 * | others   | `notify-send` (libnotify), when it is installed            |
 *
 * The text of a notification never becomes part of a command or a script.
 * A notifier that builds a command line from its text can be made to run
 * what the text says (node-notifier, GHSL-2020-373); here the script is a
 * constant, and the text reaches it as an environment variable (Windows)
 * or as a separate argument (macOS, others). No shell is involved.
 *
 * A notification is a convenience. When the program is missing, fails or
 * hangs, that is reported once through `warn` and never reaches a request.
 */

import { execFile } from 'node:child_process';
import { join } from 'node:path';

/** What to show. */
export interface DesktopNotification {
  title: string;
  body: string;
}

/** The program to start for a notification. */
export interface NotifyCommand {
  command: string;
  args: string[];
  /** Variables added to the environment of the program. */
  env?: Record<string, string>;
}

/** The longest title and body shown; longer text is cut. */
export const MAX_TITLE_CHARS = 80;
export const MAX_BODY_CHARS = 240;

/**
 * The app id Windows files the toast under: Windows PowerShell's own,
 * which every Windows installation has registered. A toast with an id
 * that is not registered is not shown.
 */
export const WINDOWS_APP_ID =
  '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';

/**
 * The PowerShell script for a toast. A constant: the text comes from the
 * environment and is escaped for XML before it is put into the toast.
 */
export const WINDOWS_TOAST_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]',
  '[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]',
  '$title = [System.Security.SecurityElement]::Escape($env:AIPP_NOTIFY_TITLE)',
  '$body = [System.Security.SecurityElement]::Escape($env:AIPP_NOTIFY_BODY)',
  '$xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
  "$xml.LoadXml('<toast><visual><binding template=\"ToastGeneric\"><text>' + $title + '</text><text>' + $body + '</text></binding></visual></toast>')",
  '$toast = New-Object Windows.UI.Notifications.ToastNotification $xml',
  '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($env:AIPP_NOTIFY_APPID).Show($toast)',
].join('\n');

/** The AppleScript for a notification; the text is `argv`. */
export const MACOS_SCRIPT_LINES: readonly string[] = [
  'on run argv',
  'display notification (item 2 of argv) with title (item 1 of argv)',
  'end run',
];

/**
 * One line of printable text: control characters become spaces, runs of
 * blanks collapse, and the result is cut at `max` characters.
 */
export function cleanText(text: string, max: number): string {
  const flat = text
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

/**
 * The program that shows `notification` on `platform`.
 *
 * @param env The environment, for the Windows system directory.
 */
export function notifyCommand(
  platform: NodeJS.Platform,
  notification: DesktopNotification,
  env: NodeJS.ProcessEnv = process.env,
): NotifyCommand {
  const title = cleanText(notification.title, MAX_TITLE_CHARS);
  const body = cleanText(notification.body, MAX_BODY_CHARS);
  if (platform === 'win32') {
    // The full path when the system directory is known, so a program named
    // powershell.exe elsewhere on the search path is not started instead.
    // Windows PowerShell, not PowerShell 7: only 5.1 can load these types.
    const root = env.SystemRoot ?? env.windir;
    return {
      command: root
        ? join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        : 'powershell.exe',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        // Base64 of the UTF-16 script: nothing in it needs quoting.
        Buffer.from(WINDOWS_TOAST_SCRIPT, 'utf16le').toString('base64'),
      ],
      env: {
        AIPP_NOTIFY_TITLE: title,
        AIPP_NOTIFY_BODY: body,
        AIPP_NOTIFY_APPID: WINDOWS_APP_ID,
      },
    };
  }
  if (platform === 'darwin') {
    return {
      command: '/usr/bin/osascript',
      args: [
        ...MACOS_SCRIPT_LINES.flatMap((line) => ['-e', line]),
        title,
        body,
      ],
    };
  }
  return {
    command: 'notify-send',
    // "--" ends the options, so text that starts with a dash stays text.
    args: ['--app-name=aipp', '--', title, body],
  };
}

/** Starts a program; the default is `execFile` without a shell. */
export type RunProgram = (
  command: NotifyCommand,
  timeoutMs: number,
  done: (error: Error | null) => void,
) => void;

const runWithExecFile: RunProgram = (command, timeoutMs, done) => {
  const child = execFile(
    command.command,
    command.args,
    {
      timeout: timeoutMs,
      windowsHide: true,
      env: { ...process.env, ...command.env },
    },
    (error) => done(error),
  );
  // The notification must not keep the gateway from stopping.
  child.unref();
};

/** Settings of {@link createDesktopNotifier}. */
export interface DesktopNotifierOptions {
  /** How long the program may run before it is stopped, ms. */
  timeoutMs: number;
  /** Where a failure is reported; called at most once. */
  warn: (message: string) => void;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  run?: RunProgram;
}

/**
 * A function that shows a notification and never throws. The first
 * failure is reported; later ones are not, so a machine without a
 * notification program does not fill the log.
 */
export function createDesktopNotifier(
  options: DesktopNotifierOptions,
): (notification: DesktopNotification) => void {
  const platform = options.platform ?? process.platform;
  const run = options.run ?? runWithExecFile;
  let warned = false;
  const failed = (reason: string): void => {
    if (!warned) {
      warned = true;
      options.warn(
        `desktop notification could not be shown (${reason}); further failures are not reported`,
      );
    }
  };
  return (notification) => {
    try {
      run(
        notifyCommand(platform, notification, options.env),
        options.timeoutMs,
        (error) => {
          if (error) {
            failed(cleanText(error.message, MAX_BODY_CHARS));
          }
        },
      );
    } catch (err) {
      failed(
        cleanText(
          err instanceof Error ? err.message : String(err),
          MAX_BODY_CHARS,
        ),
      );
    }
  };
}
