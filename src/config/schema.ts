/**
 * Configuration schema v1 (epic AIPP-2, subtask 2.3; FR-CONFIG-001/004/007).
 *
 * The single, zod-validated schema that replaces the four legacy config
 * surfaces. Every field has a default so `configSchema.parse({})` yields a
 * complete default configuration. Secrets are never embedded: providers and
 * integrations reference credentials by env var or file (FR-CONFIG-004).
 *
 * Objects use `.passthrough()` so unknown keys are preserved rather than
 * silently dropped (FR-CONFIG-003); the loader surfaces them as warnings.
 */

import { z } from 'zod';
import { DEFAULT_OVERFLOW_MONTHLY_USD } from './defaults.js';
import { mergePreset, PRESET_NAME } from './preset-merge.js';
import { catalogueModelSchema } from '../models/catalogue.js';
import { DEFAULT_CLASSIFIER_SETTINGS } from '../routing/complexity.js';

/** Config schema version. */
export const CONFIG_VERSION = 1 as const;

/** Routing modes supported by the gateway. */
export const ROUTING_MODES = [
  'standard',
  'cascade',
  'auto',
  'passthrough',
  'complexity',
] as const;

/** Tokemetry project-identity handling modes. */
export const PROJECT_MODES = ['raw', 'alias', 'hash', 'omit'] as const;

const port = z.number().int().min(1).max(65535);

/** A secret referenced by environment variable or file, never embedded. */
export const credentialRefSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('env'), name: z.string().min(1) }),
  z.object({ type: z.literal('file'), path: z.string().min(1) }),
  /**
   * One entry of a dotenv file (Task 76): several keys in one user-only
   * file, e.g. `~/.aiproviderproxy/secrets.env`. An empty or absent entry
   * means no key yet.
   */
  z.object({
    type: z.literal('dotenv'),
    path: z.string().min(1),
    name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]*$/),
  }),
]);

export const serverSchema = z
  .object({
    port: port.default(4100),
    host: z.string().min(1).default('127.0.0.1'),
    /**
     * Gateway access token. Prefer a credential reference ({type:'env',name} or
     * {type:'file',path}); an inline string is still accepted but deprecated.
     */
    accessToken: z
      .union([z.string().min(1), credentialRefSchema])
      .nullable()
      .default(null),
    /**
     * Extra names clients may use for a loopback-bound gateway in the `Host`
     * header, besides 127.0.0.1, localhost and ::1 (Task 93). A name that is
     * not listed is refused, which is what stops DNS rebinding.
     */
    allowedHosts: z.array(z.string().min(1)).default([]),
    /**
     * Local keys (Task 122): an identity per client, presented in the
     * `x-aipp-key` header and made with `aipp key create`. `optional`
     * (the default): a request without a key is served as before, one with
     * a key is recorded under the key's label and held to its limits, and
     * an unknown or revoked key is refused. `required`: inference needs a
     * valid key. `off`: the header is ignored. See docs/local-keys.md.
     */
    localKeys: z
      .object({
        mode: z.enum(['off', 'optional', 'required']).default('optional'),
      })
      .strict()
      .prefault({}),
    /**
     * Browser origins (scheme://host[:port]) allowed to call the gateway.
     * Empty by default: a request carrying any other `Origin` header than
     * the gateway's own is refused (Task 93).
     */
    allowedOrigins: z.array(z.string().min(1)).default([]),
    /**
     * Require `content-type: application/json` on POST requests (Task 93).
     * A cross-site browser form or no-cors fetch cannot send that type.
     */
    requireJsonContentType: z.boolean().default(true),
    /**
     * How long a stopping gateway waits for running requests to finish, in
     * seconds (Task 105). New requests are refused at once; after this time
     * the remaining ones are cut. 0 cuts them immediately. A second stop
     * signal ends the wait early.
     */
    shutdownGraceSeconds: z.number().int().min(0).max(3600).default(30),
    /**
     * Connections open at once (Task 142); a further one is closed. Far above
     * what the tools of one person need, and a bound for one that leaks them.
     */
    maxConnections: z.number().int().min(1).max(100_000).default(1000),
    /**
     * Apply changes to the configuration file while the gateway runs
     * (Task 115). Only the settings that can change under a running
     * process are applied; the others are reported and wait for a
     * restart. See docs/configuration.md, "Changing settings without a
     * restart".
     */
    configReload: z
      .object({
        /** Watch the file. Off: every change needs a restart. */
        enabled: z.boolean().default(true),
        /** Seconds between checks of the file. */
        pollSeconds: z.number().int().min(1).max(3600).default(5),
      })
      .strict()
      .prefault({}),
    /** What `GET /readyz` reports (Task 115). */
    readiness: z
      .object({
        /**
         * Warn when the Claude Code proxy's certificate ends within this
         * many days. An expired certificate makes the gateway not ready.
         */
        certificateWarnDays: z.number().int().min(0).max(3650).default(14),
        /**
         * Warn when more than this many events wait in the Tokemetry
         * outbox. Dead-lettered events warn at any count.
         */
        outboxPendingWarn: z.number().int().min(0).default(10_000),
      })
      .strict()
      .prefault({}),
  })
  .passthrough();

/** OpenAI Responses surface config (epic AIPP-7; FR-RESP-011/012). */
export const openaiResponsesProtocolSchema = z
  .object({
    enabled: z.boolean().default(true),
    /**
     * Hosted-tool types allowed to pass through to a direct OpenAI upstream that
     * executes them (web_search, file_search, ...). Empty means every hosted
     * tool is rejected with a capability error; the gateway never emulates them.
     */
    allowedHostedTools: z.array(z.string()).default([]),
  })
  .passthrough();

export const protocolsSchema = z
  .object({
    anthropicMessages: z.boolean().default(true),
    openaiChat: z.boolean().default(true),
    /**
     * The output cap sent to Anthropic for a Chat Completions request that
     * names none (Anthropic requires one). The response declares
     * `max_tokens(default)` in x-aipp-transform when it was applied (Task 99).
     */
    chatDefaultMaxTokens: z.number().int().positive().default(4096),
    /**
     * Ask a Chat Completions provider for token usage on a streamed request
     * the client relays as it is, by adding `stream_options.include_usage`
     * (Task 102). Without it such a stream reports no usage, so its cost is
     * unknown and its budget reservation stays open. The extra usage chunk
     * is removed from the stream when the client did not ask for it. Turn
     * off for a provider that rejects `stream_options`.
     */
    chatStreamUsage: z.boolean().default(true),
    openaiResponses: openaiResponsesProtocolSchema.prefault({}),
  })
  .passthrough();

/** Per-provider limits (Task 77); see docs/provider-limits.md. */
export const providerLimitsSchema = z
  .object({
    /** USD per `period`; reaching it skips the provider until the period ends. */
    budgetUsd: z.number().positive().optional(),
    /** `1d` and `1mo` are UTC calendar periods; `7d`, `30d` roll by UTC day. */
    period: z.enum(['1d', '7d', '30d', '1mo']).default('1mo'),
    /** Requests per minute. */
    rpm: z.number().int().positive().optional(),
    /** Tokens per minute, input (cached included) plus output. */
    tpm: z.number().int().positive().optional(),
    /** Allowed models; a trailing `*` matches a prefix. Absent: all. */
    models: z.array(z.string().min(1)).min(1).optional(),
    /** Percent-of-budget thresholds that alert once per period. */
    alertThresholds: z
      .array(z.number().positive().max(100))
      .default([50, 80, 95]),
  })
  .strict();

/**
 * Per-subscription settings (Task 77), keyed by subscription: `claude` (the
 * Claude plan through OAuth passthrough) and `codex` (Task 47). Each field
 * overrides the global default it names.
 */
export const subscriptionSettingsSchema = z
  .object({
    /** Overrides routing.dynamic.softLimit for this subscription. */
    softLimit: z.number().min(0).max(1).optional(),
    /** Overrides routing.dynamic.hardLimit for this subscription. */
    hardLimit: z.number().min(0).max(1).optional(),
    /** Overrides subscriptionWindows.thresholds for this subscription. */
    alertThresholds: z.array(z.number().positive().max(100)).optional(),
  })
  .strict();

/** The shape a provider id defined in config must have (Task 114). */
export const CUSTOM_PROVIDER_ID = /^[a-z][a-z0-9_-]{0,31}$/;

export const providerSchema = z
  .object({
    enabled: z.boolean().default(true),
    baseUrl: z.string().url().optional(),
    credential: credentialRefSchema.optional(),
    /**
     * Further API keys of the same provider (Task 129), by a label of your
     * choice. When one key is rate limited or refused, the next is tried
     * before another provider; `credential` is the account `default` and
     * goes first. References only, never a key itself. Requests on a
     * client's own credential or a subscription never use them.
     */
    accounts: z
      .record(
        z
          .string()
          .regex(
            /^(?!default$)[a-z0-9][a-z0-9_-]{0,31}$/,
            'an account label is lower-case letters, digits, "-" and "_", at most 32 characters, and not "default"',
          ),
        z.object({ credential: credentialRefSchema }).strict(),
      )
      .optional(),
    /**
     * Define a provider that has no adapter of its own (Task 114):
     * `openai-compatible` makes `providers.<id>` a provider that speaks
     * Chat Completions at `baseUrl`, reached as `<id>/<model>`. Needs
     * `baseUrl`. Ignored, with a warning, on a built-in provider.
     */
    kind: z.enum(['openai-compatible']).optional(),
    /** Name shown for a provider defined with `kind`. Default: its id. */
    displayName: z.string().min(1).max(64).optional(),
    /**
     * What a provider defined with `kind` supports. Unset fields take the
     * OpenAI-compatible defaults: streaming and tools yes, the rest no.
     */
    capabilities: z
      .object({
        streaming: z.boolean().optional(),
        tools: z.boolean().optional(),
        vision: z.boolean().optional(),
        promptCaching: z.boolean().optional(),
        reasoning: z.boolean().optional(),
      })
      .strict()
      .optional(),
    /**
     * Opt in to a private/loopback or http base URL for this provider (epic
     * AIPP-12, subtask 12.2). Off by default: SSRF validation rejects private
     * destinations unless this is set.
     */
    allowPrivateNetwork: z.boolean().default(false),
    /**
     * Whose credential reaches this provider (Task 33). `client-passthrough`
     * (the default when unset) forwards a client's own credential, but only on
     * a native, primary route to the provider it belongs to; `configured`
     * always uses the configured key and ignores client credentials.
     */
    credentialMode: z.enum(['configured', 'client-passthrough']).optional(),
    /**
     * Per-provider limits (Task 77): a budget per period, requests and
     * tokens per minute, allowed models. A provider over a limit is skipped
     * in routing; only API spend counts, never subscription use.
     */
    limits: providerLimitsSchema.optional(),
    /**
     * Upstream timeouts in ms (Task 104); each one overrides the provider
     * adapter's default. `connectMs`: opening the connection. `firstByteMs`:
     * a streamed request, until the response headers. `requestMs`: a
     * request that is not streamed, until the complete answer.
     * `streamIdleMs`: the longest silence between two chunks of a stream.
     * A request that times out after it was sent is not retried.
     */
    timeouts: z
      .object({
        connectMs: z.number().int().positive().optional(),
        firstByteMs: z.number().int().positive().optional(),
        requestMs: z.number().int().positive().optional(),
        streamIdleMs: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    /**
     * Money put on this provider's prepaid account (Task 81): the amount in
     * USD and the date it was true. `aipp balance` subtracts aipp's recorded
     * spend since then to estimate what is left, for providers without a
     * balance API.
     */
    prepaid: z
      .object({
        amountUsd: z.number().nonnegative(),
        asOf: z.iso.date().or(z.iso.datetime({ offset: true })),
      })
      .strict()
      .optional(),
  })
  .passthrough();

/**
 * Anthropic provider config: the base entry plus the subscription gate
 * (Task 33, owner decision OD-2 / D-012). `subscriptionPassthrough` forwards a
 * Claude subscription OAuth token sent by the client, on the native Anthropic
 * route only; when false such a request is refused with an explanation.
 * Unset means true for this personal deployment; see
 * docs/subscription-credentials.md for the Anthropic terms it touches.
 */
export const anthropicProviderSchema = providerSchema.extend({
  subscriptionPassthrough: z.boolean().optional(),
});

/**
 * OpenAI provider config: the base entry plus the Codex ChatGPT-login
 * pass-through (Task 47, owner Decision 4, D-021). `subscriptionPassthrough`
 * forwards a ChatGPT-login Codex's own traffic, unchanged, to
 * chatgpt.com/backend-api/codex; unset means true, false refuses it.
 */
/**
 * OpenAI models whose translated requests go through the Responses API
 * (Task 75.4). In Chat Completions, gpt-6.x refuses function tools with any
 * reasoning effort and refuses `reasoning_effort: "none"`; verified
 * 2026-12-13 against gpt-6.2-sol, gpt-6.2-astra and gpt-6.1-sol, while
 * gpt-5.4 and gpt-5.4-mini take tools there. A trailing `*` matches any rest.
 */
export const DEFAULT_RESPONSES_MODELS: readonly string[] = ['gpt-6*'];

export const openaiProviderSchema = providerSchema.extend({
  subscriptionPassthrough: z.boolean().optional(),
  /**
   * Models whose Messages requests are sent to OpenAI's Responses API instead
   * of Chat Completions (Task 75.4); default {@link DEFAULT_RESPONSES_MODELS}.
   */
  responsesModels: z.array(z.string().min(1)).optional(),
});

/**
 * Z.ai Coding Plan gate (epic AIPP-9, subtask 9.5; FR-PA-ZAI-008/009, NG-005).
 * The flag exists so config is explicit, but there is no implementation behind
 * it and startup validation rejects enabling it (see loader.ts).
 */
export const zaiCodingPlanSchema = z
  .object({ enabled: z.boolean().default(false) })
  .passthrough();

/** Z.ai provider config: the base provider entry plus the Coding Plan gate. */
/** Amazon Bedrock (Task 39): the Region whose Runtime endpoint is used. */
export const bedrockProviderSchema = providerSchema.extend({
  region: z
    .string()
    .regex(/^[a-z]{2}(-gov)?-[a-z]+-\d+$/, 'must be an AWS Region name')
    .optional(),
  /**
   * Task 107: the profile of the shared AWS credentials file to sign with
   * when no Bedrock API key and no AWS keys are in the environment. A
   * name, never a key. Default: `AWS_PROFILE`, else `default`.
   */
  profile: z.string().min(1).optional(),
  /**
   * Task 107: the cross-Region inference profile Claude models are called
   * through, which decides where the data is processed: `us`, `eu`,
   * `jp`, `au` keep it in that geography, `global` does not. Default
   * `us`.
   */
  inferenceProfile: z
    .enum(['us', 'eu', 'jp', 'au', 'apac', 'ca', 'us-gov', 'global'])
    .optional(),
  /**
   * Task 107: Anthropic model id to Bedrock model id, for ids the naming
   * rule does not produce (models older than Claude 4.6, an ARN).
   */
  models: z.record(z.string(), z.string().min(1)).optional(),
  /** Task 107: beta-flag prefixes not forwarded; replaces the default list. */
  dropBetas: z.array(z.string().min(1)).optional(),
});

/** Claude on Google Vertex AI (Task 107). No key is ever held here. */
export const vertexProviderSchema = providerSchema.extend({
  /** Google Cloud project id. Default: the env, else the credentials file. */
  project: z
    .string()
    .regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/, 'must be a project id')
    .optional(),
  /**
   * `global` (default), the multi-regions `us` and `eu`, or a region.
   * Decides where the data is processed; anything but `global` costs 10
   * percent more for current models.
   */
  location: z
    .string()
    .regex(/^(global|us|eu|[a-z]+-[a-z]+\d+)$/, 'must be a Vertex location')
    .optional(),
  /**
   * Path of a Google credentials file (service account or gcloud user).
   * Default: `GOOGLE_APPLICATION_CREDENTIALS`, else gcloud's own file.
   */
  credentialsFile: z.string().min(1).optional(),
  /** Anthropic model id to Vertex model id, where the rule does not fit. */
  models: z.record(z.string(), z.string().min(1)).optional(),
  /** Beta-flag prefixes not forwarded; replaces the default list. */
  dropBetas: z.array(z.string().min(1)).optional(),
});

export const zaiProviderSchema = providerSchema.extend({
  codingPlan: zaiCodingPlanSchema.prefault({}),
});

export const providersSchema = z
  .object({
    anthropic: anthropicProviderSchema.optional(),
    openai: openaiProviderSchema.optional(),
    zai: zaiProviderSchema.optional(),
    google: providerSchema.optional(),
    ollama: providerSchema.optional(),
    bedrock: bedrockProviderSchema.optional(),
    vertex: vertexProviderSchema.optional(),
  })
  // openai-compatible custom providers are validated like any provider entry.
  .catchall(providerSchema)
  .superRefine((providers, ctx) => {
    // Task 114: an entry that defines a provider must say where it is, and
    // its id becomes the prefix of model names.
    for (const [id, entry] of Object.entries(providers)) {
      const defined = (entry as { kind?: string; baseUrl?: string } | undefined)
        ?.kind;
      if (!defined) {
        continue;
      }
      if (!(entry as { baseUrl?: string }).baseUrl) {
        ctx.addIssue({
          code: 'custom',
          path: [id, 'baseUrl'],
          message: `providers.${id}.kind is "${defined}", so providers.${id}.baseUrl is required`,
        });
      }
      if (!CUSTOM_PROVIDER_ID.test(id)) {
        ctx.addIssue({
          code: 'custom',
          path: [id],
          message: `a provider defined in config needs an id of lower-case letters, digits, "-" or "_", starting with a letter, at most 32 characters; got "${id}"`,
        });
      }
    }
  });

/**
 * The model catalogue (Task 109): where `aipp models refresh` reads from
 * and the owner's own records. Nothing is fetched unless that command runs.
 */
export const modelCatalogueSchema = z
  .object({
    /**
     * The one endpoint a refresh may contact. Default: the models.dev
     * document (MIT licence), which lists each provider's models under the
     * ids that provider takes.
     */
    refreshUrl: z.string().url().default('https://models.dev/api.json'),
    /** `models-dev`, or `aipp` for a file in this program's own format. */
    format: z.enum(['models-dev', 'aipp']).default('models-dev'),
    /**
     * SHA-256 of the one download to accept. Absent: any download that
     * passes the shape checks is accepted.
     */
    sha256: z
      .string()
      .regex(/^[0-9a-fA-F]{64}$/, 'must be 64 hex digits')
      .optional(),
    /** `aipp doctor` warns when the facts are older than this. */
    maxAgeDays: z.number().int().positive().default(60),
    /** The owner's records; each wins over the catalogue field by field. */
    overrides: z.array(catalogueModelSchema).default([]),
  })
  .strict();

export const modelsSchema = z
  .object({
    overrides: z.record(z.string(), z.string()).prefault({}),
    catalogue: modelCatalogueSchema.prefault({}),
  })
  .passthrough();

/** A step of a score that grows with a count. */
const scoreStepSchema = z
  .object({ above: z.number().min(0), score: z.number() })
  .strict();

/** The longest keyword pattern accepted; a guard against a pasted novel. */
const MAX_KEYWORD_PATTERN = 400;

/** Whether `pattern` is a regular expression JavaScript accepts. */
function compiles(pattern: string): boolean {
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

/**
 * How the difficulty of a request is scored (Task 111). The defaults score
 * exactly as before that task. See `docs/classifier.md`.
 */
const classifierSchema = z
  .object({
    /**
     * `keywords`: word groups in the last user message, its length and the
     * text size of the conversation. `structural`: adds signals that do
     * not depend on the language (tools, tool results, reasoning asked
     * for, attachments) and sizes the conversation with its tool calls
     * and results. Switch only after `aipp classifier-eval` and the shadow
     * log (`classifierOther`) show what it would change.
     */
    mode: z.enum(['keywords', 'structural']).default('keywords'),
    /** The score from which a request is `moderate`, and `complex`. */
    thresholds: z
      .object({
        moderate: z
          .number()
          .default(DEFAULT_CLASSIFIER_SETTINGS.thresholds.moderate),
        complex: z
          .number()
          .default(DEFAULT_CLASSIFIER_SETTINGS.thresholds.complex),
      })
      .strict()
      .prefault({})
      .refine((t) => t.complex >= t.moderate, {
        message: 'thresholds.complex must not be below thresholds.moderate',
      }),
    /**
     * Word groups, each a regular expression matched against the
     * lower-cased last user message. The built-in groups are English;
     * replace them for another language, or set `[]` to score by
     * structure and size alone. A pattern is run on every routed request:
     * keep it simple.
     */
    keywords: z
      .array(
        z
          .object({
            name: z.string().min(1),
            pattern: z
              .string()
              .min(1)
              .max(MAX_KEYWORD_PATTERN)
              .refine(compiles, { message: 'not a valid regular expression' }),
            score: z.number(),
          })
          .strict(),
      )
      .default(DEFAULT_CLASSIFIER_SETTINGS.keywords),
    /** Steps on the tokens of the scored user message; each passed step adds. */
    promptTokenSteps: z
      .array(scoreStepSchema)
      .default(DEFAULT_CLASSIFIER_SETTINGS.promptTokenSteps),
    /** Steps on the conversation's tokens; the highest passed step counts. */
    contextTokenSteps: z
      .array(scoreStepSchema)
      .default(DEFAULT_CLASSIFIER_SETTINGS.contextTokenSteps),
    /** Steps on the number of messages; the highest passed step counts. */
    messageCountSteps: z
      .array(scoreStepSchema)
      .default(DEFAULT_CLASSIFIER_SETTINGS.messageCountSteps),
    /** Weights used in `structural` mode only. */
    structural: z
      .object({
        reasoning: z
          .number()
          .default(DEFAULT_CLASSIFIER_SETTINGS.structural.reasoning),
        attachments: z
          .number()
          .default(DEFAULT_CLASSIFIER_SETTINGS.structural.attachments),
        toolCountSteps: z
          .array(scoreStepSchema)
          .default(DEFAULT_CLASSIFIER_SETTINGS.structural.toolCountSteps),
        toolResultSteps: z
          .array(scoreStepSchema)
          .default(DEFAULT_CLASSIFIER_SETTINGS.structural.toolResultSteps),
      })
      .strict()
      .prefault({}),
  })
  .strict()
  .prefault({});

/** A looser object, for settings the routing section checks itself. */
const presetPart = () => z.object({}).passthrough().optional();

/**
 * One routing preset (Task 119): the routing settings it sets when it is
 * in force. Only the settings listed here can be set by a preset; the
 * merged result is checked as a whole when the configuration is read.
 */
const routingPresetSchema = z
  .object({
    /** A line for `aipp preset list`. */
    description: z.string().max(200).optional(),
    mode: z.enum(ROUTING_MODES).optional(),
    complexity: presetPart(),
    classifier: presetPart(),
    cascade: presetPart(),
    crossProviderCascade: presetPart(),
    retry: presetPart(),
    downgrade: presetPart(),
    cooldown: presetPart(),
  })
  .strict();

const routingBaseSchema = z
  .object({
    /**
     * Named sets of routing settings (Task 119), and the one in force.
     * Switch with `aipp preset use NAME`; the running gateway follows.
     */
    presets: z
      .record(z.string().regex(PRESET_NAME), routingPresetSchema)
      .default({}),
    preset: z.string().regex(PRESET_NAME).optional(),
    mode: z.enum(ROUTING_MODES).default('standard'),
    /**
     * Model per prompt tier for `complexity` and `auto` modes:
     * `{simple, moderate, complex}`, each a model id or alias. `routing.mode`
     * is the only switch; the former `enabled` flag was never read and now
     * draws a load warning (Task 83).
     */
    complexity: z.object({}).passthrough().prefault({}),
    classifier: classifierSchema,
    /**
     * `cascade` mode's escalation chain: `{models: [...]}`, the first model
     * primary and the rest fallbacks in order. Switched by `routing.mode`
     * alone, like `complexity` (Task 83).
     */
    cascade: z.object({}).passthrough().prefault({}),
    crossProviderCascade: z
      .object({
        enabled: z.boolean().default(false),
        triggerStatuses: z.array(z.number().int()).default([429, 529, 503]),
        /** Ordered provider ids to try; primary first, rest are fallbacks. */
        providers: z.array(z.string()).default([]),
        /** Custom [from][to][model] mappings overlaid on the built-ins. */
        modelMapping: z
          .record(
            z.string(),
            z.record(z.string(), z.record(z.string(), z.string())),
          )
          .prefault({}),
      })
      .passthrough()
      .prefault({}),
    /**
     * Dynamic cheapest-adequate routing (Task 68). `shadow` records, once per
     * session, where it would route without moving traffic. `live` (Task 73,
     * D-012 amendment) also moves a canary share of new subscription sessions
     * to the chosen model on aipp's own key. Prices come from the Tokemetry
     * snapshot.
     */
    dynamic: z
      .object({
        mode: z.enum(['off', 'shadow', 'live']).default('off'),
        /**
         * Live mode: percent of sessions (by a stable hash of the session id)
         * that overflow may move; the rest stay on the subscription (Task 73,
         * owner Decision 7: a 10% canary first, sign-off before 100).
         */
        canaryPercent: z.number().int().min(0).max(100).default(10),
        /**
         * Live mode: monthly USD (UTC calendar month) that overflow may spend
         * on aipp's keys; counts overflow spend only (owner Decision 3 and
         * 2026-12-16). At the cap new sessions stay on the subscription and
         * moved sessions are refused. `budget.monthlyUsd` still caps all API
         * spend.
         */
        overflowMonthlyUsd: z
          .number()
          .min(0)
          .default(DEFAULT_OVERFLOW_MONTHLY_USD),
        /** Projected end-of-window use (0..1) where the shadow price starts. */
        softLimit: z.number().min(0).max(1).default(0.8),
        /** Projected use where the subscription costs its full list price. */
        hardLimit: z.number().gt(0).max(1).default(1.0),
        /** Output tokens assumed per request when estimating cost. */
        expectedOutputTokens: z.number().int().positive().default(1000),
        /**
         * Task 107 (owner decision 2026-12-22): a session that leaves the
         * subscription goes to the same Claude model on Bedrock or Vertex
         * when one is set up and beats staying, before a cheaper
         * different model. False restores plain cheapest-adequate.
         */
        preferSameModel: z.boolean().default(true),
        /**
         * Share of input a warm model reads from its prompt cache (Task 70);
         * the owner's week of 2026-12-04..11 measured 0.978.
         */
        cachedShare: z.number().min(0).max(1).default(0.95),
        /**
         * Expected turns per session, over which a switch's one-time cache
         * rewrite is spread (Task 70; measured mean 14, 2026-12-04..11).
         */
        sessionTurns: z.number().int().positive().default(14),
        /**
         * Subscription downshift (Task 72): an easy session on a large
         * Claude model would move to a smaller one on the same plan. Shadow
         * only: a live move rewrites subscription traffic on the owner's own
         * token, which D-012 forbids; its 2026-12-16 amendment covers only
         * overflow onto aipp's keys at session start (Task 73).
         */
        downshift: z
          .object({
            mode: z.enum(['off', 'shadow']).default('shadow'),
            /** Requested models that may move; trailing `*` is a prefix. */
            from: z
              .array(z.string().min(1))
              .default(['claude-opus-*', 'claude-fable-*']),
            simple: z.string().min(1).default('claude-haiku-5-5'),
            moderate: z.string().min(1).default('claude-sonnet-5-5'),
          })
          .strict()
          .prefault({}),
        /**
         * Owner ratings, keyed `provider/model`, overlaid on the built-in
         * ones; `null` removes a built-in rating.
         */
        qualityTiers: z
          .record(
            z.string(),
            z
              .object({
                tier: z.enum(['fast', 'strong', 'frontier']),
                tools: z.boolean().default(true),
                vision: z.boolean().default(false),
                contextTokens: z.number().int().positive(),
                score: z.number().optional(),
                source: z.string().optional(),
                asOf: z.string().optional(),
              })
              .nullable(),
          )
          .prefault({}),
      })
      .passthrough()
      .refine((d) => d.softLimit < d.hardLimit, {
        message: 'routing.dynamic.softLimit must be below hardLimit',
      })
      .prefault({}),
    /** Per-provider cooldown circuit breaker (epic AIPP-10, 10.4). */
    cooldown: z
      .object({
        enabled: z.boolean().default(true),
        allowedFails: z.number().int().min(1).default(3),
        windowSeconds: z.number().int().min(1).default(60),
        cooldownSeconds: z.number().int().min(1).default(120),
        /**
         * How long a rate-limited account and model is skipped when the
         * provider's 429 did not say when to come back (Task 106).
         */
        rateLimitSeconds: z.number().int().min(1).default(60),
        /**
         * The longest a provider's own retry-after is believed, in seconds;
         * after it a probe is allowed whatever the header said.
         */
        maxRetryAfterSeconds: z.number().int().min(1).default(3600),
        /**
         * The share of calls in the window that must have failed before
         * the failure count opens the breaker (0 to 1).
         */
        minFailureRatio: z.number().min(0).max(1).default(0.5),
      })
      .passthrough()
      .prefault({}),
    /** Budget-driven auto-downgrade to a cheaper model (epic AIPP-10, 10.2). */
    downgrade: z
      .object({
        enabled: z.boolean().default(false),
        thresholdPercent: z.number().min(0).default(80),
        mapping: z.record(z.string(), z.string()).prefault({}),
      })
      .passthrough()
      .prefault({}),
    /** Pre-stream same-model retry with backoff (epic AIPP-10, 10.3). */
    retry: z
      .object({
        maxRetries: z.number().int().min(0).default(2),
        baseDelayMs: z.number().int().min(0).default(250),
        maxDelayMs: z.number().int().min(0).default(4000),
        jitter: z.boolean().default(true),
      })
      .passthrough()
      .prefault({}),
    policy: z
      .object({ enforce: z.boolean().default(false) })
      .passthrough()
      .prefault({}),
    /**
     * Eligibility records (Task 34; PRD 7.2, 11): hard filters on the
     * (provider, account, credential) tuple of every hop, fallbacks included.
     * `unknown` and `disallowed` are never dispatched. Built-in records allow
     * the configured key, the client's own key on its native primary route and
     * an Anthropic subscription; entries here override them.
     */
    /**
     * Session binding (Task 38). In complexity/auto/cascade modes a session
     * keeps the model its first turn was routed to. Sessions are identified
     * by `x-aipp-session-id` or `x-claude-code-session-id`.
     */
    session: z
      .object({
        ttlMinutes: z.number().positive().default(120),
        maxSessions: z.number().int().positive().default(2000),
        /** Re-route a pinned session after a context compaction. */
        breakOnCompaction: z.boolean().default(false),
      })
      .strict()
      .prefault({}),
    /**
     * Provider-bound conversation state (Task 38): signed thinking and
     * encrypted reasoning are refused on a hop that would drop or replay
     * them elsewhere (`reject`), or dropped with a declared transform.
     */
    continuation: z
      .object({
        onBoundState: z.enum(['reject', 'transform']).default('reject'),
      })
      .strict()
      .prefault({}),
    /**
     * Request override headers (Task 119): `x-aipp-model`, `x-aipp-cache`,
     * `x-aipp-fallback`, `x-aipp-dynamic`. `allow` lists the kinds that
     * are honoured; the others are ignored and named in the response.
     */
    /**
     * Session classes (Task 119): recognise background calls, subagents
     * and long-context turns, and record where a route per class would
     * have sent them. `shadow` only records; nothing is moved.
     */
    sessionClasses: z
      .object({
        mode: z.enum(['off', 'shadow']).default('off'),
        /** No tools and at most this many output tokens: a background call. */
        backgroundMaxOutputTokens: z.number().int().min(2).default(4096),
        /** A system prompt that starts with one of these is a subagent's. */
        subagentMarkers: z
          .array(z.string().min(1).max(200))
          .max(20)
          .default(['You are a Claude agent']),
        /** At or over this many estimated input tokens: long context. */
        longContextTokens: z.number().int().min(1).default(200_000),
        /** The model each class would be routed to. */
        routes: z
          .object({
            background: z.string().min(1).optional(),
            subagent: z.string().min(1).optional(),
            longContext: z.string().min(1).optional(),
          })
          .strict()
          .prefault({}),
      })
      .strict()
      .prefault({}),
    /**
     * Outbound secret scan (Task 120): look for key-shaped strings in a
     * request before it goes to a provider the client did not address.
     * Never applies to a request on a subscription. `action` is what
     * happens for a provider that `providers` does not name: `log`
     * (send, and record the rule and count), `redact` (send with each
     * secret replaced by a marker) or `refuse` (do not send there; the
     * next candidate is tried). See src/routing/secret-scan.ts.
     */
    secretScan: z
      .object({
        enabled: z.boolean().default(true),
        action: z.enum(['log', 'redact', 'refuse']).default('log'),
        providers: z
          .record(
            z.string().min(1),
            z.enum(['allow', 'log', 'redact', 'refuse']),
          )
          .default({}),
        /**
         * The generic rule: a name such as `api_key` or `password`
         * assigned a long value of at least `minEntropy` bits per
         * character. Off by default: it reports many values that are
         * not secrets.
         */
        generic: z
          .object({
            enabled: z.boolean().default(false),
            minEntropy: z.number().min(0).max(8).default(3.5),
            minLength: z.number().int().min(8).max(200).default(20),
          })
          .strict()
          .prefault({}),
      })
      .strict()
      .prefault({}),
    requestOverrides: z
      .object({
        enabled: z.boolean().default(true),
        allow: z
          .array(z.enum(['model', 'cache', 'fallback', 'dynamic']))
          .default(['model', 'cache', 'fallback', 'dynamic']),
      })
      .strict()
      .prefault({}),
    eligibility: z
      .array(
        z
          .object({
            provider: z.string().min(1),
            account: z.string().min(1).optional(),
            credential: z.enum(['subscription', 'client', 'configured']),
            status: z.enum(['allowed', 'disallowed', 'unknown']),
            evidence: z.string().optional(),
            reviewer: z.string().optional(),
            date: z.string().optional(),
            billingPool: z.string().optional(),
          })
          .strict(),
      )
      .default([]),
    /**
     * What each provider/account does with session content sent with aipp's
     * configured key (Task 80). Only `no-training` is dispatched; `unknown`
     * and `training` are refused. Built-in records cover Anthropic, OpenAI
     * and Bedrock (no-training) and Google (training: unbilled project); see
     * src/routing/content-use.ts.
     */
    contentUse: z
      .array(
        z
          .object({
            provider: z.string().min(1),
            account: z.string().min(1).optional(),
            use: z.enum(['no-training', 'training', 'unknown']),
            evidence: z.string().optional(),
            reviewer: z.string().optional(),
            date: z.string().optional(),
          })
          .strict(),
      )
      .default([]),
    /**
     * Per-project data-region rule (Task 69, owner Decision 2): a hop is sent
     * only when its provider's region is allowed for the request's project
     * (`x-aipp-project`, written by `aipp connect --project`). China-hosted
     * (`cn`) is not in the default list. See src/routing/data-region.ts.
     */
    dataRegion: z
      .object({
        default: z
          .array(z.string().min(1))
          .default(['us', 'eu', 'global', 'local']),
        projects: z.record(z.string(), z.array(z.string().min(1))).default({}),
        providers: z.record(z.string(), z.string().min(1)).default({}),
        models: z
          .array(
            z
              .object({
                provider: z.string().min(1),
                modelPrefix: z.string().min(1),
                region: z.string().min(1),
              })
              .strict(),
          )
          .default([]),
      })
      .strict()
      .prefault({}),
  })
  .passthrough();

/**
 * The `routing` section. Beyond its fields: `preset` must name an entry
 * of `presets`, and every preset must give valid routing settings when
 * applied, so a broken preset is reported when the configuration is read
 * and not when someone switches to it.
 */
export const routingSchema = routingBaseSchema.superRefine((routing, ctx) => {
  if (
    routing.preset !== undefined &&
    !Object.hasOwn(routing.presets, routing.preset)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['preset'],
      message: `no preset named "${routing.preset}" in routing.presets`,
    });
  }
  for (const [name, preset] of Object.entries(routing.presets)) {
    const merged = routingBaseSchema.safeParse(mergePreset(routing, preset));
    if (!merged.success) {
      const issue = merged.error.issues[0];
      ctx.addIssue({
        code: 'custom',
        path: ['presets', name, ...issue.path],
        message: `with this preset applied: ${issue.message}`,
      });
    }
  }
});

/**
 * Unified budget enforcement (epic AIPP-11, subtask 11.2). One daily/hourly/
 * per-request spend ceiling with a breach action; replaces the two overlapping
 * legacy trackers.
 */
export const budgetSchema = z
  .object({
    enabled: z.boolean().default(false),
    dailyUsd: z.number().nonnegative().default(50),
    hourlyUsd: z.number().nonnegative().default(10),
    perRequestUsd: z.number().nonnegative().default(2),
    /**
     * Ceiling for the UTC calendar month (Task 75.1); 0, the default, means
     * no monthly ceiling.
     */
    monthlyUsd: z.number().nonnegative().default(0),
    /** What a breach does; `block` by default (OD-6, Task 36). */
    onBreach: z.enum(['block', 'warn', 'downgrade', 'alert']).default('block'),
    downgradeTo: z.string().default('claude-sonnet-4-6'),
    alertThresholds: z.array(z.number()).default([50, 80, 95]),
    /**
     * Ledger rows older than this are compacted: spend rolled up per hour,
     * closed reservations deleted, stale uncertain ones written off with an
     * audit row (Task 57).
     */
    retentionDays: z.number().int().positive().default(90),
    /**
     * Price events from a local snapshot of Tokemetry's rate cards (Task 25,
     * D-013). Needs integrations.tokemetry.baseUrl and a credential with the
     * query:read scope. There is no built-in price table: without a snapshot
     * every event is unpriced (counted, never booked as $0).
     */
    useTokemetryPricing: z.boolean().default(true),
    /** How long a fetched price snapshot is used before it is refreshed. */
    pricingTtlMinutes: z.number().int().positive().default(60),
    /**
     * Soft admission (Task 36): how a hop's worst-case cost is estimated
     * before it is sent. See docs/budget.md.
     */
    admission: z
      .object({
        charsPerToken: z.number().positive().default(3),
        defaultMaxOutputTokens: z.number().int().positive().default(4096),
        imageTokens: z.number().int().nonnegative().default(1600),
      })
      .strict()
      .prefault({}),
    /**
     * What a model without a price costs (Task 102). `fallback` (the
     * default) sends the hop and reserves and books it at a fallback price:
     * `inputUsdPerMTok` and `outputUsdPerMTok` when both are set, otherwise
     * the highest input and output price known for the same provider.
     * `refuse` does not send a hop whose model has no price of its own.
     * `freeProviders` cost nothing (local runtimes). The multipliers price a
     * cache read or write as a multiple of the input price when the snapshot
     * has no price for that category. See docs/budget.md.
     */
    unpriced: z
      .object({
        action: z.enum(['fallback', 'refuse']).default('fallback'),
        inputUsdPerMTok: z.number().nonnegative().optional(),
        outputUsdPerMTok: z.number().nonnegative().optional(),
        freeProviders: z.array(z.string()).default(['ollama']),
        cacheReadMultiplier: z.number().nonnegative().default(1),
        cacheWriteShortMultiplier: z.number().nonnegative().default(1.25),
        cacheWriteLongMultiplier: z.number().nonnegative().default(2),
      })
      .strict()
      .prefault({}),
  })
  .passthrough();

/** Response cache (epic AIPP-11, subtask 11.4): exact-match, deterministic-gated. */
export const cacheSchema = z
  .object({
    // Off by default (Task 29 / OD-4): coding-agent turns almost never repeat
    // exactly, so the hit rate is near zero while a wrong replay is costly.
    enabled: z.boolean().default(false),
    maxSizeMb: z.number().positive().default(100),
    defaultTtlSeconds: z.number().int().positive().default(3600),
    onlyWhenDeterministic: z.boolean().default(true),
    unsetTemperatureIsDeterministic: z.boolean().default(false),
  })
  .passthrough();

/** Alerting (epic AIPP-11, subtask 11.3): threshold/anomaly/breach + opt-in webhook. */
const desktopNotificationsSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** Seconds the notification program may run before it is stopped. */
    timeoutSeconds: z.number().int().min(1).max(120).default(15),
  })
  .strict()
  .prefault({});

export const alertsSchema = z
  .object({
    enabled: z.boolean().default(false),
    webhookUrl: z.string().url().optional(),
    // Opt-in for a webhook on a private or loopback host (Task 30).
    webhookAllowPrivateNetwork: z.boolean().default(false),
    cooldownMs: z.number().int().min(0).default(300_000),
    maxHistory: z.number().int().positive().default(500),
    /** Days an alert is kept in the local alert store (Task 113). */
    retentionDays: z.number().int().positive().default(7),
    /**
     * Also show each alert on this machine's desktop. Off by default. Local
     * only: it starts a program of the operating system and sends nothing.
     */
    desktopNotifications: desktopNotificationsSchema,
  })
  .passthrough();

/**
 * Subscription-window awareness (Task 67): read the plan's rolling-window
 * utilization from subscription responses and alert at these percentages.
 */
export const subscriptionWindowsSchema = z
  .object({
    enabled: z.boolean().default(true),
    thresholds: z.array(z.number().gt(0).max(100)).min(1).default([80, 95]),
    /**
     * The least time between two writes of unchanged window readings, in
     * ms (Task 113). A change in a window is written without waiting.
     */
    writeIntervalMs: z.number().int().min(0).default(60_000),
    /**
     * Show a notification on this machine's desktop when a window crosses
     * one of `thresholds` (Task 116). Off by default. Local only: it
     * starts a program of the operating system and sends nothing.
     */
    desktopNotifications: desktopNotificationsSchema,
  })
  .passthrough();

/**
 * Prompt-cache health per session (Task 118): notices a session whose
 * prompt cache stopped being reused. Token counts only. The defaults are
 * set from recorded sessions; see docs/cache-health.md.
 */
export const cacheHealthSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Requests with a smaller prompt are ignored. */
    minPromptTokens: z.number().int().min(0).default(20_000),
    /** Cached requests the cache-read share is taken over. */
    windowRequests: z.number().int().min(2).max(100).default(6),
    /** Requests needed before a session is judged. */
    minRequests: z.number().int().min(1).max(100).default(5),
    /** Below this share of prompt tokens read from cache, alert. */
    minReadShare: z.number().gt(0).lt(1).default(0.4),
    /** Sessions quiet for longer are left out of reports. */
    activeMinutes: z.number().int().min(1).default(120),
  })
  .strict()
  .refine((c) => c.minRequests <= c.windowRequests, {
    message: 'minRequests must not be larger than windowRequests',
    path: ['minRequests'],
  });

/** Anomaly detection (epic AIPP-11, subtask 11.3): sliding-window heuristics. */
export const anomalySchema = z
  .object({
    enabled: z.boolean().default(false),
    velocityThreshold: z.number().int().positive().default(50),
    tokenExplosionUsd: z.number().nonnegative().default(5),
    repetitionThreshold: z.number().int().positive().default(20),
    windowMs: z.number().int().positive().default(300_000),
    /**
     * Requests the detector remembers (Task 113). It keeps at least as
     * many as the larger of the two count thresholds above.
     */
    maxBufferSize: z.number().int().positive().max(100_000).default(100),
  })
  .passthrough();

/** An ascending list of histogram bucket bounds in seconds. */
const bucketsSchema = z
  .array(z.number().positive())
  .min(1)
  .max(40)
  .refine((list) => list.every((b, i) => i === 0 || b > list[i - 1]), {
    message: 'bucket bounds must be in ascending order, without repeats',
  });

/**
 * Local metrics (Task 115): `GET /metrics` in the Prometheus text format,
 * behind the management-auth rule. Held in memory; nothing is sent
 * anywhere.
 */
export const metricsSchema = z
  .object({
    /** Collect metrics and serve them. Off: the route answers 404. */
    enabled: z.boolean().default(true),
    /**
     * Histogram buckets, in seconds, for request and attempt durations.
     * The default reaches ten minutes, because a long agent turn does.
     */
    durationBucketsSeconds: bucketsSchema.default([
      0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600,
    ]),
    /** Histogram buckets, in seconds, for the time to the first token. */
    firstTokenBucketsSeconds: bucketsSchema.default([
      0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60,
    ]),
    /**
     * The most series one metric keeps. Past it, new label combinations
     * are counted under `other`, so memory stays bounded.
     */
    maxSeries: z.number().int().min(10).max(100_000).default(1000),
  })
  .strict();

/**
 * The local JSON-lines logs other than the history log (Task 113): the
 * routing log, the window-burn log and the dynamic shadow log. The history
 * log has its own, shorter retention in `contentLog`, because it can hold
 * prompts.
 */
export const logsSchema = z
  .object({
    /**
     * Days a log entry is kept. The running gateway removes older entries
     * at start and then every `contentLog.pruneIntervalMinutes`.
     */
    retentionDays: z.number().int().positive().default(90),
    /**
     * Maximum size of each log in bytes (default 256 MiB). Past it the
     * oldest entries are removed, also inside `retentionDays`.
     */
    maxBytes: z
      .number()
      .int()
      .positive()
      .default(256 * 1024 * 1024),
    /**
     * Time a log line waits in memory before it is written, in ms. Lines
     * of the last interval are lost if the process is killed; a normal
     * stop writes them. Applies to the history log too.
     */
    flushIntervalMs: z.number().int().min(0).max(60_000).default(250),
  })
  .strict();

export const contentLogSchema = z
  .object({
    enabled: z.boolean().default(true),
    retentionDays: z.number().int().positive().default(7),
    maxEntries: z.number().int().positive().default(10000),
    /**
     * Maximum size of history.jsonl in bytes (Task 85; default 500 MiB).
     * Past it, the stored content of the oldest entries is dropped and their
     * metadata kept. Claude Code resends the whole conversation each turn,
     * so content grows quadratically per session; 500 MiB held about two
     * days of the owner's traffic in December 2026.
     */
    maxBytes: z
      .number()
      .int()
      .positive()
      .default(500 * 1024 * 1024),
    /**
     * How often the running gateway prunes the log, in minutes (Task 85).
     * At most 35791: Node turns a timer delay above 2^31-1 ms into 1 ms,
     * which would prune non-stop.
     */
    pruneIntervalMinutes: z.number().int().positive().max(35791).default(60),
  })
  .passthrough();

/**
 * The council (Task 74, owner Decision 5): several answers to one hard
 * question, ranked by judges of another family, synthesized by a chairman.
 * Off by default because every call spends API money. The defaults are
 * Self-MoA: one strong model sampled three times.
 */
export const councilSchema = z
  .object({
    enabled: z.boolean().default(false),
    proposers: z
      .array(z.string().min(1))
      .min(1)
      .max(26)
      .default(['claude-opus-5-5', 'claude-opus-5-5', 'claude-opus-5-5']),
    judges: z.array(z.string().min(1)).min(1).default(['gpt-6.2-sol']),
    chairman: z.string().min(1).default('claude-opus-5-5'),
    /** Hard cap per council call, USD; a stage that could pass it is skipped. */
    maxCostUsd: z.number().positive().default(1),
    /** Answer rounds; 2 allows one revision when the judges disagree. */
    maxRounds: z.number().int().min(1).max(3).default(2),
    /** Kendall's W at or above which the judges agree. */
    agreementThreshold: z.number().min(0).max(1).default(0.6),
    maxTokens: z.number().int().positive().default(4096),
  })
  .strict();

/**
 * The live conformance probe (Task 124): a few minimal requests to each
 * target model on a schedule, to notice a provider changing its API. Off
 * by default because every run spends API money, a little. Switching it
 * on approves scheduled runs of up to `maxUsdPerRun` each.
 */
export const conformanceSchema = z
  .object({
    /** The schedule. A run on request needs only `targets`. */
    enabled: z.boolean().default(false),
    /** Time between scheduled runs; a week by default. */
    intervalHours: z.number().positive().default(168),
    /** The models to probe, as a client names them. None by default. */
    targets: z
      .array(
        z
          .object({
            model: z.string().min(1),
            /** Sent as `x-aipp-project`, for providers that need one. */
            project: z.string().min(1).optional(),
          })
          .strict(),
      )
      .default([]),
    /** A scheduled run whose estimate is above this does not start. */
    maxUsdPerRun: z.number().positive().default(0.05),
    /** Output limit of each probe request; models that think need room. */
    maxTokens: z.number().int().positive().default(512),
    /** Longest one probe request may take. */
    timeoutSeconds: z.number().int().positive().default(60),
  })
  .strict();

/** Mesh is local-only in v1: no remote URL is accepted. */
export const meshSchema = z
  .object({ enabled: z.boolean().default(false) })
  .passthrough();

export const tokemetrySchema = z
  .object({
    enabled: z.boolean().default(false),
    baseUrl: z.string().url().optional(),
    // Opt-in for an ingest endpoint on a private or loopback host (Task 30).
    allowPrivateNetwork: z.boolean().default(false),
    credential: credentialRefSchema.optional(),
    machine: z.string().optional(),
    project: z
      .object({
        mode: z.enum(PROJECT_MODES).default('hash'),
        value: z.string().optional(),
      })
      .passthrough()
      .prefault({}),
    queuePath: z.string().optional(),
    batchMaxEvents: z.number().int().positive().default(100),
    batchMaxBytes: z.number().int().positive().default(1_000_000),
    queueMaxBytes: z.number().int().positive().default(50_000_000),
    /**
     * How a failed export is retried (Task 103). An event is retried with
     * a delay that doubles from `baseBackoffMs` up to `maxBackoffMs`, and
     * is dead-lettered only after it has failed for `maxAgeDays`. Dead
     * events stay in the outbox; `aipp tokemetry redrive` queues them again.
     */
    retry: z
      .object({
        maxAgeDays: z.number().positive().default(7),
        baseBackoffMs: z.number().int().positive().default(1000),
        maxBackoffMs: z.number().int().positive().default(300_000),
      })
      .strict()
      .prefault({}),
    /**
     * How long finished rows stay in the outbox (Task 103): exported rows
     * for `exportedDays`, dead rows for `deadDays`. Pending rows are never
     * deleted. `0` keeps the rows of that kind forever.
     */
    retention: z
      .object({
        exportedDays: z.number().nonnegative().default(7),
        deadDays: z.number().nonnegative().default(90),
      })
      .strict()
      .prefault({}),
    /**
     * How long rows claimed for one export are reserved for the claiming
     * process, so a second gateway on the same outbox does not send them
     * too (Task 103). Longer than an export request can take.
     */
    claimLeaseSeconds: z.number().int().positive().default(120),
    /**
     * Push subscription-window readings as limit snapshots (Task 67.3). Uses
     * `baseUrl`; `credential` should be a token with only the `ingest:limits`
     * scope, and falls back to the integration's credential when unset.
     * Independent of `enabled`, which exports usage events.
     */
    limits: z
      .object({
        enabled: z.boolean().default(false),
        credential: credentialRefSchema.optional(),
      })
      .strict()
      .prefault({}),
  })
  .passthrough();

/** A single tool entry within a pack. `inherit` defers to the pack default. */
export const toolEntrySchema = z
  .object({
    name: z.string().min(1),
    policy: z.enum(['allow', 'deny', 'inherit']).default('inherit'),
    requiresConfirmation: z.boolean().optional(),
  })
  .passthrough();

/** A named tool pack: an allow/deny set with a default for unlisted tools. */
export const toolPackSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().default(''),
    tools: z.array(toolEntrySchema).default([]),
    defaultPolicy: z.enum(['allow', 'deny']).default('deny'),
    version: z.string().default('1.0.0'),
  })
  .passthrough();

/** Per-agent pack additions/removals and explicit tool overrides. */
export const agentAuthConfigSchema = z
  .object({
    allowPacks: z.array(z.string()).default([]),
    denyPacks: z.array(z.string()).default([]),
    toolOverrides: z.record(z.string(), z.enum(['allow', 'deny'])).prefault({}),
  })
  .passthrough();

/** Which packs and agent entry apply to one client surface. */
const toolSelectionSchema = z
  .object({
    packs: z.array(z.string()).optional(),
    agent: z.string().optional(),
  })
  .strict();

/**
 * Tool authorization (deny-by-default when enabled; FR-TOOLS-008).
 * Experimental: see `docs/configuration.md`.
 */
export const toolsSchema = z
  .object({
    enabled: z.boolean().default(false),
    /**
     * The packs that are active for every request (Task 112): built-in
     * (`code`, `read-only`, `search`, `file-ops`) or your own. With
     * enforcement on and none active, a request that offers tools is
     * refused.
     */
    activePacks: z.array(z.string()).default([]),
    /** The `agents` entry that applies to every request. */
    agent: z.string().optional(),
    /**
     * A selection per client surface, which replaces `activePacks` and
     * `agent` for requests on it. The surface is the one thing the gateway
     * knows about a client without trusting what the client says.
     */
    surfaces: z
      .object({
        anthropic_messages: toolSelectionSchema.optional(),
        openai_responses: toolSelectionSchema.optional(),
        openai_chat: toolSelectionSchema.optional(),
      })
      .strict()
      .prefault({}),
    /**
     * A selection per local-key label (Task 137), which goes before the
     * surface's. A client can leave its key out unless
     * `server.localKeys.mode` is `required`.
     */
    clients: z.record(z.string().min(1), toolSelectionSchema).prefault({}),
    /**
     * Also let the request choose: `X-Task-Type` names a pack to add and
     * `X-Agent-Id` an `agents` entry. Off by default, because the client
     * the policy restricts writes those headers.
     */
    trustClientHeaders: z.boolean().default(false),
    /** Custom packs; overlay (and may override) the built-in packs by name. */
    packs: z.array(toolPackSchema).default([]),
    /** Agent auth configs keyed by agent id. */
    agents: z.record(z.string(), agentAuthConfigSchema).prefault({}),
    /** Global explicit deny list; always wins over pack/agent policy. */
    denyList: z.array(z.string()).default([]),
  })
  .passthrough();

export const integrationsSchema = z
  .object({ tokemetry: tokemetrySchema.prefault({}) })
  .passthrough();

/** The complete config schema v1. */
/**
 * Local storage settings (Task 28). `sqlite.synchronous` defaults to `full`,
 * which keeps committed rows on power loss; `normal` is an explicit opt-in
 * trade-off (faster, may lose recent commits on OS crash or power failure).
 * `busyTimeoutMs` bounds how long a write waits for a competing writer.
 */
export const storageSchema = z
  .object({
    sqlite: z
      .object({
        synchronous: z.enum(['full', 'normal']).default('full'),
        busyTimeoutMs: z.number().int().min(0).max(60_000).default(1000),
      })
      .prefault({}),
  })
  .prefault({});

/**
 * The Claude Code proxy (Task 82, D-022): an HTTPS proxy Claude Code uses
 * instead of `ANTHROPIC_BASE_URL`, so Remote Control stays available while
 * aipp routes its requests. On by default: the gateway starts it and, on
 * its first start, creates its authority and token, which nothing trusts
 * until `aipp connect claude` names them in Claude Code's settings.
 * Loopback only: a non-loopback host is refused at startup.
 */
export const proxySchema = z
  .object({
    enabled: z.boolean().default(true),
    host: z.string().min(1).default('127.0.0.1'),
    port: port.default(4101),
    /**
     * The local key (Task 122) the proxy presents for requests that come
     * without one, so Claude Code in proxy mode has an identity without a
     * key in its own settings. Inline or a credential reference.
     */
    clientKey: z
      .union([z.string().min(1), credentialRefSchema])
      .nullable()
      .default(null),
  })
  .strict();

export const configSchema = z
  .object({
    version: z.literal(CONFIG_VERSION).default(CONFIG_VERSION),
    server: serverSchema.prefault({}),
    proxy: proxySchema.prefault({}),
    protocols: protocolsSchema.prefault({}),
    providers: providersSchema.prefault({}),
    models: modelsSchema.prefault({}),
    routing: routingSchema.prefault({}),
    budget: budgetSchema.prefault({}),
    cache: cacheSchema.prefault({}),
    alerts: alertsSchema.prefault({}),
    subscriptionWindows: subscriptionWindowsSchema.prefault({}),
    /** Per-subscription overrides (Task 77): `claude`, `codex`. */
    subscriptions: z
      .object({
        claude: subscriptionSettingsSchema.optional(),
        codex: subscriptionSettingsSchema.optional(),
      })
      .strict()
      .prefault({}),
    anomaly: anomalySchema.prefault({}),
    cacheHealth: cacheHealthSchema.prefault({}),
    council: councilSchema.prefault({}),
    conformance: conformanceSchema.prefault({}),
    contentLog: contentLogSchema.prefault({}),
    logs: logsSchema.prefault({}),
    metrics: metricsSchema.prefault({}),
    mesh: meshSchema.prefault({}),
    tools: toolsSchema.prefault({}),
    integrations: integrationsSchema.prefault({}),
    storage: storageSchema,
  })
  .passthrough();

/** The validated, defaulted config type. */
export type Config = z.infer<typeof configSchema>;
export type CredentialRef = z.infer<typeof credentialRefSchema>;
export type RoutingMode = (typeof ROUTING_MODES)[number];

/** Names of the known top-level config sections. */
export const KNOWN_TOP_LEVEL_KEYS: readonly string[] = Object.keys(
  configSchema.shape,
);

/** Build a complete configuration from defaults. */
export function defaultConfig(): Config {
  return configSchema.parse({});
}
