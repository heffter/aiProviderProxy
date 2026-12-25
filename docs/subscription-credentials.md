# Client credentials and the Claude subscription gate

aipp can forward the credential a client sends (Claude Code's subscription
login, an API key, a Codex ChatGPT login) instead of its own configured key.
This page says exactly when it does, and what Anthropic's terms say about the
subscription case, so that turning it on is an informed choice (owner decision
OD-2, [D-012](architecture/decisions/D-012-subscription-passthrough.md),
Task 33).

## When a client credential is forwarded

A client credential travels with an upstream request only when all of these
hold:

1. The provider's `credentialMode` is `client-passthrough`. This is the default
   when `providers.<id>.credentialMode` is unset. Set `configured` to always use
   the configured key and ignore client credentials for that provider.
2. The route is native: the client and the upstream speak the same protocol,
   with no translation. Examples: Anthropic Messages to Anthropic, Chat
   Completions forwarded verbatim, Responses to OpenAI.
3. The hop is the primary hop, or a retry of it after a dropped connection
   (Task 141). It is never forwarded on an account rotation, budget downgrade
   or fallback.
4. The credential belongs to that provider:
   - Anthropic tokens (`sk-ant-...`) go to Anthropic only.
   - A ChatGPT login (marked by `chatgpt-account-id`, or by the issuer of its
     token) goes to no provider API. Only the Codex pass-through carries it, to
     chatgpt.com (`aipp connect codex`).
   - A Claude subscription token goes only to `https://api.anthropic.com`, or to
     a `baseUrl` on this machine.
   - Any other key, whose vendor its shape does not tell, goes only to the
     provider of the model the client named, looked up in the built-in
     catalogue. When a routing mode, a policy rule or a model override sends
     the request to another vendor, the key stays behind (Task 54.2). Before,
     an OpenAI key could reach DeepSeek or Groq this way. The model counts as
     the body names it, also when `x-aipp-model` replaces it. Bedrock never
     takes a client key.
5. The credential is in the header the provider reads: `authorization`, and for
   Anthropic also `x-api-key`. The provider's adapter must take client keys at
   all; Groq, xAI, DeepSeek, Mistral, Together, Fireworks and Perplexity do not.

In every other case the credential headers (`authorization`, `x-api-key`,
`x-goog-api-key`, `api-key`, `chatgpt-account-id`) are removed and the
provider's configured key is used. The request then counts as `configured` for
every rule (eligibility, content use, limits), and the response says so with
`x-aipp-credential: configured` (Task 141). Client credentials are never stored, logged
or exported. The response cache keys only on a salted SHA-256 fingerprint of
the credential, and the cache is off by default.

Each attempt records whose credential it used as `credentialClass`
(`subscription`, `client` or `configured`), exported as
`extra.gateway.credential_class`. Subscription traffic is not counted as API
spend by the budget (`subscriptionEvents` in its status).

## The subscription gate

A request carrying a Claude subscription OAuth token (`sk-ant-oat...`) is
handled as follows.

When `providers.anthropic.subscriptionPassthrough` is `true`, which is the
default when unset for this personal deployment:

- The route is pinned to the requested Anthropic model.
- There is no complexity, cascade or cross-provider routing, no policy
  override, no budget downgrade, no fallback, no retry and no account
  rotation. A failure is returned to the client as is. If an eligibility
  record disallows the request's account for subscription traffic, the
  request is refused (403) rather than moved to another account, where the
  operator's key would serve it (Task 59).
- If the requested model is not an Anthropic model, the token is not used and
  the request is routed normally with configured keys.
- On `/v1/responses` and `/v1/chat/completions` the token is never
  forwarded: it travels only on `/v1/messages`, unchanged, to Anthropic. A
  request for a Claude model that carries it there is refused (403), and so is
  a request for an OpenAI model with a ChatGPT login. As a fallback behind
  another model such a hop is passed over and the next one gets its turn. aipp does not replace a
  plan by a key that is billed per token (Task 141). To allow that, set
  `providers.anthropic.credentialMode` (or `providers.openai.credentialMode`)
  to `configured`.
- The tool policy (`tools`) still applies.

When it is `false`, `/v1/messages` and `/v1/messages/count_tokens` refuse such
a request with `403 permission_error`, naming the setting.

Eligibility records ([eligibility.md](eligibility.md)) apply on top of this.
A built-in record allows `anthropic/default/subscription`. A
`routing.eligibility` record can disallow it, or disallow `client` keys for a
provider, and the request is then refused before dispatch.

```jsonc
{
  "providers": {
    "anthropic": { "subscriptionPassthrough": false },
    "zai": { "credentialMode": "configured" },
  },
}
```

## What Anthropic's terms say

From <https://code.claude.com/docs/en/legal-and-compliance>, section "Usage
policy" > "Authentication and credential use", quoted verbatim on 2026-12-09:

> Claude Code authenticates with Anthropic's servers using OAuth tokens or API
> keys. These authentication methods serve different purposes:
>
> - **OAuth authentication** is intended exclusively for purchasers of Claude
>   Free, Pro, Max, Ultra, Team, and Enterprise subscription plans and is
>   designed to support ordinary use of Claude Code and other native Anthropic
>   applications. [...]
> - **Developers** building products or services that interact with Claude's
>   capabilities, including those using the Agent SDK, should use API key
>   authentication through Claude Console or a supported cloud provider.
>   Anthropic does not permit third-party developers to offer Claude.ai login
>   into their own applications, or to route requests through Free, Pro, Max,
>   or Ultra plan credentials on behalf of their users. Moreover, developers
>   may not collect, store, or intermediate Claude.ai credentials or session
>   tokens — sign-in to a Claude account must complete through Anthropic's own
>   flow.

> This does not restrict how customers provision and manage their own API keys
> or third-party inference provider credentials [...]. Nor does it prevent an
> end user from signing in to the unmodified Claude Code binary with their own
> Claude subscription [...].

> Anthropic reserves the right to take measures to enforce these restrictions
> and may do so without prior notice.

Link markup is removed and `[...]` marks omitted sentences and examples. Forwarding your own token
through a gateway you run for yourself is not the "on behalf of their users"
case. It can still be read as intermediating the token, and Anthropic may
enforce without notice. That is the risk the owner accepted in OD-2. Do not
offer this to other users. If you are unsure, set `subscriptionPassthrough`
to `false` and use an API key.
