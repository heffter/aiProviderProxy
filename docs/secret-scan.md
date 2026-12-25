# Outbound secret scan

A prompt can carry a credential: a pasted `.env`, a key in a stack trace,
a private key in a file the agent read. As long as the request goes to
the provider you addressed, that is between you and that provider. When
the gateway sends the request somewhere else (a fallback after an
outage, a cascade, an overflow route), the credential goes to a third
party you did not pick for this request.

The secret scan (Task 120) looks at a request before it leaves for
another provider and does what you configured: log it, redact it, or
keep it from that provider.

By default it only logs.

## When a request is scanned

A hop is scanned when both are true:

- its provider is not the provider of the model the request names, and
- it is not on a subscription.

A request on a Claude or Codex subscription is never scanned: it only
ever goes to its own provider. A request that is served by the provider
it named is not scanned either, whatever the settings.

The body is scanned once per request, when the first hop that needs it
comes up. A request that never leaves its provider costs nothing.

## What is detected

Key formats with a fixed prefix and length:

| Rule                        | What it matches                                         |
| --------------------------- | ------------------------------------------------------- |
| `private-key`               | A PEM private key block, from `BEGIN` to `END`.         |
| `anthropic-key`             | `sk-ant-...` API, admin and OAuth tokens.               |
| `openai-key`                | `sk-proj-`, `sk-svcacct-`, `sk-admin-` and legacy keys. |
| `openrouter-key`            | `sk-or-v1-...`                                          |
| `aws-access-key-id`         | `AKIA`, `ASIA`, `ABIA`, `ACCA` access key ids.          |
| `github-token`              | `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` tokens.          |
| `github-fine-grained-token` | `github_pat_...`                                        |
| `gitlab-token`              | `glpat-...`                                             |
| `slack-token`               | `xoxb-`, `xoxp-`, `xoxa-`, `xoxr-`, `xoxs-` tokens.     |
| `google-api-key`            | `AIza...`                                               |
| `stripe-key`                | `sk_live_` and `rk_live_` keys.                         |
| `npm-token`                 | `npm_...`                                               |
| `huggingface-token`         | `hf_...`                                                |
| `xai-key`                   | `xai-...`                                               |
| `groq-key`                  | `gsk_...`                                               |

A match is dropped when it looks like documentation rather than a key:
it contains a word such as `example` or `your_api_key`, or it has too
little variety to be random (`ghp_aaaa...`, `sk-ant-api03-xxxx...`).

### The generic rule

`routing.secretScan.generic.enabled` adds one more rule,
`generic-secret`: a name such as `api_key`, `password` or `token`,
assigned a value of at least `minLength` characters with at least
`minEntropy` bits of entropy per character.

It is off by default, on purpose. Published comparisons of secret
scanners trace most false positives to generic patterns and entropy
tests, and the measurements below agree. Switch it on with `log` first.

### What it does not detect

- Passwords and tokens without a known format, unless the generic rule
  is on and they are written as an assignment.
- JSON Web Tokens. They are often not secret, and are common in prompts.
- A key written with unusual JSON escapes (`sk-ant-...`). For `log`
  and `refuse` the body is read as the client sent it, without decoding.
- Anything in a response. Only requests are scanned.

This is a net for accidents. It is not a guarantee that no secret leaves.

## Actions

| Action   | What happens to a hop whose request holds a key                                                |
| -------- | ---------------------------------------------------------------------------------------------- |
| `allow`  | No scan for this provider.                                                                     |
| `log`    | The request is sent as it is. The finding is recorded.                                         |
| `redact` | Each key is replaced by `<redacted:RULE>` in what this hop sends. The finding is recorded.     |
| `refuse` | The hop is skipped, like a hop in a data region that is not allowed. The finding is recorded.  |

`routing.secretScan.action` is the action for every provider that
`routing.secretScan.providers` does not name.

```json
{
  "routing": {
    "secretScan": {
      "action": "log",
      "providers": { "zai": "refuse", "openai": "redact" }
    }
  }
}
```

Notes on each:

- **`refuse`** removes one candidate. The next candidate is tried. If
  none is left, the client gets the error of the last provider that
  failed, or a "not eligible" error that names the rule:
  `the request holds key-shaped text (github-token) and zai is set to
refuse it (routing.secretScan)`.
- **`redact`** changes the request, and says so: the response carries
  `secret-redaction` in `x-aipp-transform`. The model sees the marker
  instead of the key, so a task that needs the key (for example "why is
  this token rejected") will get a worse answer. Nothing is put back in
  the response.
- **`log`** changes nothing about the request.

## What is recorded

One line per request and provider in `secret-scan.jsonl` in the data
directory, only when something was found:

```json
{
  "ts": "2026-12-23T09:14:02.511Z",
  "requestId": "...",
  "provider": "zai",
  "model": "glm-5.2",
  "action": "log",
  "findings": [{ "rule": "github-token", "count": 1 }],
  "chars": 48211
}
```

The rule and the count. The matched text is never returned by the
scanner, never logged and never stored. The log follows
`logs.retentionDays`.

## Reading it

```bash
aipp policy secrets            # the last 30 days
aipp policy secrets --days 7
```

```
Key-shaped strings in requests leaving for another provider, the last 30 days: 3 requests
  requests  matches  provider      rule                        action
         2        2  zai           github-token                sent, logged
         1        1  zai           private-key                 sent, logged
```

`aipp policy explain` shows the scan for each hop that would leave, for
the request it is given:

```
   secret scan: log; this request holds no key-shaped text
```

## Measurements

Taken on the owner's machine on 2026-12-23. They are one machine's
numbers, not a guarantee.

**False positives.** The built-in rules were run over 3,271 recorded
request bodies (259 MB) of real coding sessions: no finding. Over this
repository's own sources and documents (2.9 MB, a gateway that talks
about API keys all day): no finding. The generic rule, on the same
repository text: 87 findings; on every tenth recorded body (327): 12
bodies with a finding, 37 matches. The matched texts were not looked at,
so how many were real secrets is not known. The repository findings
cannot be: there are no secrets in it.

There were no real keys in the recorded bodies to find, so these numbers
say nothing about how many real keys the rules catch. That is covered by
tests with generated keys of each shape, not by field data.

**Time.** The scan runs in the request's own thread. Median of 15 runs:

| Body    | Built-in rules | With the generic rule |
| ------- | -------------- | --------------------- |
| 20 kB   | 0.15 ms        | 0.7 ms                |
| 210 kB  | 1.4 ms         | 7.4 ms                |
| 1.24 MB | 8.4 ms         | 38 ms                 |
| 2.87 MB | 18 ms          | 91 ms                 |

Over the recorded bodies the built-in rules took 0.35 ms on average (79
kB average size). The gateway's budget for its own overhead is 50 ms at
the 95th percentile (`docs/architecture/performance-baseline.md`); the
built-in rules stay inside it for bodies up to several megabytes. The
generic rule is about five times slower.

## Settings

| Field                                  | Default | Meaning                                                                  |
| -------------------------------------- | ------- | ------------------------------------------------------------------------ |
| `routing.secretScan.enabled`           | `true`  | Scan requests that leave for another provider.                           |
| `routing.secretScan.action`            | `log`   | `log`, `redact` or `refuse`, for providers not named below.              |
| `routing.secretScan.providers`         | `{}`    | An action per provider id: `allow`, `log`, `redact` or `refuse`.         |
| `routing.secretScan.generic.enabled`   | `false` | The generic rule.                                                        |
| `routing.secretScan.generic.minEntropy`| `3.5`   | Least entropy of the value, bits per character.                          |
| `routing.secretScan.generic.minLength` | `20`    | Least length of the value.                                               |

A change takes effect without a restart.

A routing preset cannot change these settings.

## In the content log

The named rules also run over what the content log stores, whatever the action
for the provider is, so a key the scan knows is not kept on disk (Task 142). The
generic rule takes part when it is enabled.
