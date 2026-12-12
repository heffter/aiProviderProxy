# Connecting tools and running at logon

Two commands put aipp in front of your coding tools and keep it running.
Both are reversible.

## `aipp connect` and `aipp disconnect`

```bash
aipp connect claude            # user scope: ~/.claude/settings.json
aipp connect claude --project  # this repository: .claude/settings.json
aipp connect codex             # ~/.codex/config.toml
aipp connect --status          # what each tool points at now
aipp disconnect claude         # put back what was there before
aipp disconnect codex
```

- **Claude Code**: sets `env.ANTHROPIC_BASE_URL` to
  `http://127.0.0.1:<port>`. A subscription login keeps working: Claude Code
  sends its OAuth token to the gateway, which passes it through to Anthropic
  ([D-012](architecture/decisions/D-012-subscription-passthrough.md)). New
  sessions use the gateway; running ones keep their connection.
  With `--project` it also adds the line `x-aipp-project: <folder name>` to
  `env.ANTHROPIC_CUSTOM_HEADERS` (other header lines are kept). The gateway
  uses it for the per-project data-region rule and never forwards it upstream
  ([eligibility.md](eligibility.md#data-regions-per-project)). `disconnect`
  removes only that line. User scope sends no project, so the default regions
  apply. A folder name that is not a plain name (letters, digits, `.`, `_`,
  `-`) gets no header, and `connect` says so.
- **Codex**: adds an `aipp` model provider (Responses protocol, base URL
  `http://127.0.0.1:<port>/v1`, `env_key = "OPENAI_API_KEY"`) and selects it
  with `model_provider = "aipp"`.

Safety rules:

- **The gateway must be answering.** `connect` probes `/health` first and
  refuses otherwise, so a tool is never pointed at a dead port.
- **Loopback only.** When the gateway binds a non-loopback host, clients must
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
  `connect-state.json` in the aipp home and restored exactly by `disconnect`.
  The first time aipp changes a file it also keeps a copy as
  `<file>.aipp-backup`. If you changed the value yourself after connecting,
  `disconnect` leaves it alone and says so.
- A settings file that is not valid JSON is never rewritten.

## `aipp service install` and `uninstall`

```bash
aipp service install     # start the gateway at logon, and start it now
aipp service status
aipp service uninstall
```

| Platform | What `install` does                                                                                                                                                                                                         |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows  | Writes `aiproviderproxy-supervisor.ps1` to the aipp home and `aiproviderproxy.cmd` to your Startup folder, then starts the supervisor. The supervisor probes `/health` every minute and starts the gateway when it is down. |
| Linux    | Writes a systemd user unit and runs `systemctl --user enable --now`.                                                                                                                                                        |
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
upgrading it.

`aipp service template` still prints a definition for a manual install (for
example a Scheduled Task where you have elevation).
