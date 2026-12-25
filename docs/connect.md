# Connecting tools and running at logon

Two commands put aipp in front of your coding tools and keep it running.
Both are reversible.

## `aipp connect` and `aipp disconnect`

```bash
aipp connect claude                       # user scope, through the aipp proxy
aipp connect claude --project             # this repository: .claude/settings.local.json
aipp connect claude --base-url [--project] # the older ANTHROPIC_BASE_URL mode
aipp connect codex                        # ~/.codex/config.toml
aipp connect codex --key-env AIPP_KEY     # and present the local key in that variable
aipp connect --status          # what each tool points at now
aipp disconnect claude         # put back what was there before
aipp disconnect codex
```

- **Claude Code, proxy mode (the default, Task 82)**: sets `HTTPS_PROXY`,
  `NODE_EXTRA_CA_CERTS` and `NO_PROXY` so Claude Code reaches
  `api.anthropic.com` through aipp's local proxy, which hands its model
  requests to the gateway. Claude Code's endpoint does not change, so
  **Remote Control stays available**. The gateway creates the proxy's
  authority and token on its first start; a gateway started before the
  upgrade needs one restart. Project scope writes `.claude/settings.local.json` (kept out of git)
  because the value holds the proxy token. Everything about this mode,
  including its security model and troubleshooting, is in
  [remote-control.md](remote-control.md) and
  [D-022](architecture/decisions/D-022-claude-proxy.md).
- **Claude Code, `--base-url` mode**: sets `env.ANTHROPIC_BASE_URL` to
  `http://127.0.0.1:<port>` in `settings.json` (project scope:
  `.claude/settings.json`). Claude Code then turns Remote Control off. It is
  also the mode used when `proxy.enabled` is false. Connecting in one mode
  undoes the other for the same scope. A subscription login keeps working: Claude Code
  sends its OAuth token to the gateway, which passes it through to Anthropic
  ([D-012](architecture/decisions/D-012-subscription-passthrough.md)). New
  sessions use the gateway; running ones keep their connection.
  With `--project` it also adds the line `x-aipp-project: <folder name>` to
  `env.ANTHROPIC_CUSTOM_HEADERS` (other header lines are kept). The gateway
  uses it for the per-project data-region rule and never forwards it upstream
  (both modes write it; in proxy mode the proxy also strips it from traffic
  that goes to Anthropic)
  ([eligibility.md](eligibility.md#data-regions-per-project)). `disconnect`
  removes only that line, and puts back one you had before. User scope sends no project, so the default regions
  apply. A folder name that is not a plain name (letters, digits, `.`, `_`,
  `-`) gets no header, and `connect` says so.
- **Codex**: adds an `aipp` model provider (Responses protocol, base URL
  `http://127.0.0.1:<port>/v1`, `env_key = "OPENAI_API_KEY"`) and selects it
  with `model_provider = "aipp"`.

Safety rules:

- **The gateway must be answering.** `connect` probes `/health` first and
  refuses otherwise, so a tool is never pointed at a dead port. In proxy mode the
  proxy must take the current token and show the current certificate as well
  (Task 147). A gateway that was started before `aipp proxy init --rotate` still
  runs the proxy from before: restart it, then run the command again. Nothing is
  written before that. `--base-url` works without the proxy.
- **Loopback only (`--base-url` and Codex).** Proxy mode is not affected: the
  proxy adds the gateway token itself, so it never lands in a settings file.
  When the gateway binds a non-loopback host, clients must
  send its access token ([D-011](architecture/decisions/D-011-gateway-token-on-inference.md)).
  aipp will not write that token into a tool's plain-text config; set
  `ANTHROPIC_CUSTOM_HEADERS="x-aipp-token: ..."` (Claude Code) or
  `env_http_headers` (Codex) yourself, as in
  [integrations/claude-code.md](integrations/claude-code.md).
- **ChatGPT-login Codex passes through (Task 47).** A Codex signed in with a
  ChatGPT account keeps its login: `connect` sets the top-level
  `openai_base_url` to `http://127.0.0.1:<port>/backend-api/codex` instead of
  selecting the aipp provider, and the gateway forwards that traffic to
  ChatGPT unchanged ([integrations/codex.md](integrations/codex.md)).
  `auth.json` is read only for its login mode and never written.
- **Only aipp's own keys are touched.** The previous value is recorded in
  `connect-state.json` in the aipp home and restored exactly by `disconnect`
  (in proxy mode, per key, with only a SHA-256 of what aipp wrote, so the
  proxy token is not copied there).
  The first time aipp changes a file it also keeps a copy as
  `<file>.aipp-backup`. That of a project's settings goes to
  `connect-backups` in the aipp home, because git would see it beside the file
  (Task 147); `connect` names a copy an earlier version left there. If you
  changed the value yourself after connecting, `disconnect` leaves it alone and
  says so. After a further `connect`, `disconnect` puts back the value you had
  set, not the one from before the first.
- A settings file that is not valid JSON is never rewritten. A `config.toml` that
  sets `model_provider`, `openai_base_url` or `model_providers` in a form aipp does
  not edit (a quoted name, a text of several lines, an inline table) is refused:
  a second setting beside it would make the file invalid.
- A settings file is replaced in one step (a temporary file renamed over it),
  so a crash cannot leave Claude Code or Codex with a half-written file. A
  file that is a symbolic link is written through to its target.

## `aipp codex`: several ChatGPT logins

For a person with more than one ChatGPT plan of their own. Each login has its
own Codex home (`CODEX_HOME`), and you name the one to start:

```bash
aipp codex add work        # makes ~/.codex-work, with a copy of your settings
aipp codex work login      # sign in there, once; Codex does this itself
aipp codex                 # how full each plan is
aipp codex work            # start Codex with it; further words go to Codex
aipp codex main            # the login you had before
aipp codex remove work     # forget the name; the folder stays
```

```
Codex logins
  main   5h 18% used (resets in 1h 4m), 7d 24% used (resets in 4d 0h); read 2h 0m ago
  work   no reading yet: it comes with the first request through aipp
```

- **You choose.** aipp shows the numbers. It does not pick a login, and a
  running session never changes accounts. OpenAI's terms forbid circumventing
  rate limits. They do not say whether using two plans of your own is fine, so
  think about that before you use a second plan because the first is full.
- **aipp keeps no login token.** It stores the names and folders. From each
  `auth.json` it reads the account id, to match the plan readings. A login
  kept in the system keyring has no such file and is shown as not signed in.
- The readings come from requests that pass through aipp. A further login is
  connected to aipp at its first start when the main one is;
  `aipp disconnect codex` undoes all of them.
- Give the main login a name of its own with
  `aipp codex add private --home ~/.codex`.
- `aipp codex remove` takes the login off aipp first, so Codex keeps working in
  that folder without it (Task 147).
- Codex keeps sessions, history and `AGENTS.md` per home. A session can only be
  resumed with the login that started it.

## `aipp service install` and `uninstall`

```bash
aipp service install     # start the gateway at logon, and start it now
aipp service status
aipp service uninstall
```

| Platform | What `install` does                                                                                                                                                                                                         |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows  | Writes `aiproviderproxy-supervisor.ps1` to the aipp home and `aiproviderproxy.cmd` to your Startup folder, then starts the supervisor. The supervisor probes `/health` every minute and starts the gateway when it is down. |
| Linux    | Writes a systemd user unit and runs `systemctl --user enable` and `restart`.                                                                                                                                                        |
| macOS    | Writes a launchd agent to `~/Library/LaunchAgents` and loads it.                                                                                                                                                            |

On Windows no elevation is needed: Scheduled Task registration is denied
without it on many machines, so the Startup folder is used instead. The
supervisor logs to `supervisor.log`, and the gateway's output goes to
`gateway.log` and `gateway.err.log`, all in the aipp home.

`uninstall` removes the files. On Windows the supervisor sees its script is
gone and exits within a minute; a gateway that is already running keeps
running until you stop it or log off.

The service runs the `aipp` you invoked `install` from. Install from a
stable location (a global `npm install`, or a release checkout), not from a
working tree you rebuild, and re-run `aipp service install` after moving or
upgrading it. On Windows the new supervisor then takes over from the running one
within a few minutes (Task 147). On Linux the gateway is restarted, which ends
running requests after its grace period; on macOS the change applies at the next
logon, or after `uninstall` and `install`. A supervisor from before Task 147 does not make room; the
command says so, and [operator.md](operator.md) has the steps.

A service does not see the environment of your shell. `install` and `template`
write `AIPP_HOME` and `AIPP_CONFIG_PATH` into the service when they are set where
you run them; a Windows Scheduled Task cannot hold them, and `template` says so.

`aipp service template` still prints a definition for a manual install (for
example a Scheduled Task where you have elevation).
