/**
 * Prompt complexity classifier (epic AIPP-10, subtask 10.1; FR-ROUTE-002).
 *
 * A faithful port of the legacy heuristic (standalone-proxy.ts:1429-1481) onto
 * canonical messages. Scoring is deliberately last-user-message-scoped for the
 * keyword signals -- system prompts (AGENTS.md, SOUL.md) are huge for agent
 * workloads and would otherwise force every request to "complex" -- while the
 * whole-conversation token/message floor still captures the large-context case
 * where the last user turn is tiny but the real work lives in a 100K+ context.
 *
 * The classifier is pure and content-only: it takes already-extracted message
 * text so no protocol-specific parsing leaks in, and it never emits the text
 * anywhere (it returns a label and a score, not the prompt).
 */

/** Complexity band a request is classified into. */
export type Complexity = 'simple' | 'moderate' | 'complex';

/** A message reduced to the fields the classifier scores. */
export interface ClassifierMessage {
  role: string;
  /** Concatenated text content of the message (non-text parts dropped). */
  text: string;
}

/** Result of {@link classifyComplexity}: the band plus the raw signals. */
export interface ComplexityResult {
  complexity: Complexity;
  score: number;
  /** Estimated tokens of the last user message (the keyword-scored text). */
  lastUserTokens: number;
  /**
   * Estimated tokens the context floor was applied to: the text of every
   * message in `keywords` mode, the whole conversation with its tool calls
   * and results in `structural` mode.
   */
  totalTokens: number;
}

/** Rough token estimate: ~4 characters per token (legacy convention). */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Facts about a request that do not depend on the language it is written
 * in (Task 111). Read from the request's structure, never from its words.
 */
export interface RequestSignals {
  /**
   * Estimated tokens of the conversation: every message with its tool
   * calls, tool results and attachments, but not the system prompt and not
   * the tool definitions. Those two are the same on every turn of an agent
   * client (tens of thousands of tokens for Claude Code) and say nothing
   * about how hard this turn is.
   */
  conversationTokens: number;
  /** Tools the request offers. */
  toolCount: number;
  /** Tool results in the conversation: how far into an agent loop it is. */
  toolResults: number;
  /** The client asked the model to reason (thinking, reasoning effort). */
  reasoning: boolean;
  /** The request carries an image or a document. */
  attachments: boolean;
  /** Messages, or input items, in the conversation. */
  messageCount: number;
}

/** A step of a score that grows with a count: `score` once `above` is passed. */
export interface ScoreStep {
  above: number;
  score: number;
}

/** A group of words that marks a kind of work. */
export interface KeywordRule {
  /** What the group stands for, for the config's reader. */
  name: string;
  /** A regular expression, matched against the lower-cased scored text. */
  pattern: string;
  score: number;
}

/** How the classifier scores a request (`routing.classifier`). */
export interface ClassifierSettings {
  /**
   * `keywords`: the scoring aipp has always used: word groups in the last
   * user message, its length, and the text size of the conversation.
   * `structural`: the same word groups (empty the list for a language
   * they do not fit) plus signals read from the request's structure, with
   * the size taken from the whole conversation, tool calls and results
   * included.
   */
  mode: 'keywords' | 'structural';
  /** The score from which a request is `moderate`, and `complex`. */
  thresholds: { moderate: number; complex: number };
  keywords: KeywordRule[];
  /** Steps on the tokens of the scored user message; each passed step adds. */
  promptTokenSteps: ScoreStep[];
  /** Steps on the conversation's tokens; the highest passed step counts. */
  contextTokenSteps: ScoreStep[];
  /** Steps on the number of messages; the highest passed step counts. */
  messageCountSteps: ScoreStep[];
  /** Used in `structural` mode only. */
  structural: {
    /** Added when the client asked the model to reason. */
    reasoning: number;
    /** Added when the request carries an image or a document. */
    attachments: number;
    /** Steps on the number of tools offered; the highest passed counts. */
    toolCountSteps: ScoreStep[];
    /** Steps on the number of tool results so far; the highest passed counts. */
    toolResultSteps: ScoreStep[];
  };
}

/**
 * The built-in settings. In `keywords` mode they reproduce the scoring
 * before Task 111 exactly; the structural weights are a first proposal to
 * be measured in shadow mode and with `aipp classifier-eval` before
 * `mode` is switched.
 */
export const DEFAULT_CLASSIFIER_SETTINGS: ClassifierSettings = Object.freeze({
  mode: 'keywords',
  thresholds: { moderate: 2, complex: 4 },
  keywords: [
    {
      name: 'code',
      pattern: '```|function |class |const |let |import ',
      score: 2,
    },
    {
      name: 'analysis',
      pattern: 'analyze|compare|evaluate|assess|review|audit',
      score: 2,
    },
    {
      name: 'math and logic',
      pattern: 'calculate|compute|solve|equation|prove|derive',
      score: 2,
    },
    {
      name: 'several steps',
      pattern: 'first.*then|step \\d|1\\).*2\\)|phase \\d',
      score: 2,
    },
    {
      name: 'architecture',
      pattern:
        'architect|infrastructure|distributed|microservice|system design|scalab',
      score: 3,
    },
    {
      name: 'writing and building',
      pattern: 'write a (story|essay|article|report)|create a|design a|build a',
      score: 2,
    },
    {
      name: 'implementation',
      pattern: 'implement|refactor|debug|optimize|migrate',
      score: 2,
    },
    {
      name: 'planning',
      pattern: 'strategy|roadmap|plan for|how (would|should|can) (we|i|you)',
      score: 1,
    },
  ],
  promptTokenSteps: [
    { above: 500, score: 1 },
    { above: 2000, score: 2 },
    { above: 5000, score: 2 },
  ],
  contextTokenSteps: [
    { above: 20000, score: 2 },
    { above: 50000, score: 3 },
    { above: 100000, score: 5 },
  ],
  messageCountSteps: [
    { above: 20, score: 1 },
    { above: 50, score: 2 },
  ],
  structural: {
    reasoning: 2,
    attachments: 1,
    toolCountSteps: [{ above: 0, score: 1 }],
    toolResultSteps: [
      { above: 2, score: 1 },
      { above: 9, score: 2 },
    ],
  },
}) as ClassifierSettings;

/** The score of the highest step `value` has passed, 0 when none. */
function highestStep(steps: readonly ScoreStep[], value: number): number {
  let best: ScoreStep | undefined;
  for (const step of steps) {
    if (value > step.above && (!best || step.above > best.above)) {
      best = step;
    }
  }
  return best?.score ?? 0;
}

/** The sum of the scores of every step `value` has passed. */
function passedSteps(steps: readonly ScoreStep[], value: number): number {
  let sum = 0;
  for (const step of steps) {
    if (value > step.above) {
      sum += step.score;
    }
  }
  return sum;
}

const compiledKeywords = new WeakMap<readonly KeywordRule[], RegExp[]>();

/** The rules' patterns, compiled once per rule list. */
function keywordPatterns(rules: readonly KeywordRule[]): RegExp[] {
  let compiled = compiledKeywords.get(rules);
  if (!compiled) {
    compiled = rules.map((rule) => new RegExp(rule.pattern));
    compiledKeywords.set(rules, compiled);
  }
  return compiled;
}

/** What {@link classifyComplexity} may be given besides the messages. */
export interface ClassifyOptions {
  settings?: ClassifierSettings;
  /** Needed for `structural` mode; without them it scores like `keywords`. */
  signals?: RequestSignals;
}

/**
 * Classify the complexity of a request from its messages.
 *
 * Keyword signals are scored against the last `user` message only (falling back
 * to the whole set when there is no user message); the context-size and
 * message-count floors are computed across all messages. With the built-in
 * settings: score >= 4 is `complex`, >= 2 is `moderate`, else `simple`.
 *
 * In `structural` mode (Task 111) the context floor is applied to the whole
 * conversation, tool calls and results included, and the signals that do not
 * depend on language are added. The count of the English word "and" is left
 * out of that mode.
 */
export function classifyComplexity(
  messages: ClassifierMessage[],
  options: ClassifyOptions = {},
): ComplexityResult {
  const settings = options.settings ?? DEFAULT_CLASSIFIER_SETTINGS;
  const signals = options.signals;
  const structural = settings.mode === 'structural' && signals !== undefined;
  // A user message with no text is an agent tool-result turn (Anthropic sends
  // tool results as user content blocks). Scoring it would rate every turn of
  // a tool loop as trivial, so the instruction that started the loop -- the
  // last user message that carries text -- is scored instead (Task 65).
  const userMessages = messages.filter(
    (m) => m.role === 'user' && m.text.trim().length > 0,
  );
  const scored =
    userMessages.length > 0
      ? [userMessages[userMessages.length - 1]]
      : messages;
  const text = scored
    .map((m) => m.text)
    .join(' ')
    .toLowerCase();
  const lastUserTokens = estimateTokens(text);

  let score = 0;
  const patterns = keywordPatterns(settings.keywords);
  settings.keywords.forEach((rule, i) => {
    if (patterns[i].test(text)) {
      score += rule.score;
    }
  });
  // Token-based scaling of the scored text (cumulative).
  score += passedSteps(settings.promptTokenSteps, lastUserTokens);
  if (!structural) {
    // Multiple concepts / requirements. English only, so not in
    // `structural` mode.
    const andCount = (text.match(/\band\b/g) || []).length;
    if (andCount >= 3) score += 1;
    if (andCount >= 5) score += 1;
  }

  // Whole-conversation context-size floor: a hard signal regardless of the
  // last-message keyword score (agent workloads carry the complexity in context).
  const totalTokens = structural
    ? signals.conversationTokens
    : estimateTokens(messages.map((m) => m.text).join(' '));
  score += highestStep(settings.contextTokenSteps, totalTokens);
  // Message-count signal: long conversations imply multi-step reasoning.
  score += highestStep(
    settings.messageCountSteps,
    structural ? signals.messageCount : messages.length,
  );
  if (structural) {
    if (signals.reasoning) score += settings.structural.reasoning;
    if (signals.attachments) score += settings.structural.attachments;
    score += highestStep(settings.structural.toolCountSteps, signals.toolCount);
    score += highestStep(
      settings.structural.toolResultSteps,
      signals.toolResults,
    );
  }

  const complexity: Complexity =
    score >= settings.thresholds.complex
      ? 'complex'
      : score >= settings.thresholds.moderate
        ? 'moderate'
        : 'simple';
  return { complexity, score, lastUserTokens, totalTokens };
}

/**
 * Content part types that carry text: Anthropic and Chat Completions `text`,
 * and the Responses API's `input_text` / `output_text` (Task 65).
 */
const TEXT_PART_TYPES: ReadonlySet<string> = new Set([
  'text',
  'input_text',
  'output_text',
]);

/**
 * Reduce arbitrary message content (a string, or an array of content parts) to
 * the plain text the classifier scores. Non-text parts (images, tool blocks)
 * contribute nothing. Handlers use this to build {@link ClassifierMessage}s from
 * their surface-specific request shapes.
 */
export function messageText(content: unknown): string {
  if (typeof content === 'string') {
    return withoutInjectedContext(content);
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return withoutInjectedContext(part);
        const p = part as { type?: string; text?: string };
        return p && TEXT_PART_TYPES.has(p.type ?? '')
          ? withoutInjectedContext(p.text ?? '')
          : '';
      })
      .filter((s) => s.length > 0)
      .join(' ');
  }
  return '';
}

/**
 * Context a client injects into the user turn, not written by the user:
 * Claude Code wraps CLAUDE.md, memory and reminders in `<system-reminder>`
 * blocks (observed live, 2026-12-11). Since about 2026-12-16 the tag can
 * carry attributes (`<system-reminder id="...">`), which the first
 * pattern missed (found during Task 79).
 */
const INJECTED_CONTEXT =
  /<system-reminder(?:\s[^>]*)?>[\s\S]*?<\/system-reminder>/g;

/**
 * Text without client-injected context (Task 68.5). Scoring a one-line prompt
 * together with 18,000 characters of injected CLAUDE.md rated it `complex`;
 * a turn that is only injected context reads as empty, like a tool-result
 * turn, so the instruction before it is scored.
 */
function withoutInjectedContext(text: string): string {
  return text.includes('<system-reminder')
    ? text.replace(INJECTED_CONTEXT, '').trim()
    : text;
}

/**
 * Normalize a list of `{ role, content }` messages into
 * {@link ClassifierMessage}s using {@link messageText}.
 */
export function normalizeMessages(
  messages: Array<{ role?: string; content?: unknown }>,
): ClassifierMessage[] {
  return messages.map((m) => ({
    role: m.role ?? '',
    text: messageText(m.content),
  }));
}

/**
 * The classifier messages of a request body on any surface: `messages`
 * (Messages, Chat Completions) or `input` (Responses), where a string `input`
 * is a single user message. Input items without a role, such as function-call
 * outputs, become empty non-user entries: they count toward the message-count
 * signal but carry no text to score.
 */
export function requestMessages(body: unknown): ClassifierMessage[] {
  const b = (body ?? {}) as { messages?: unknown; input?: unknown };
  if (Array.isArray(b.messages)) {
    return normalizeMessages(
      b.messages as Array<{ role?: string; content?: unknown }>,
    );
  }
  if (typeof b.input === 'string') {
    return [{ role: 'user', text: b.input }];
  }
  if (Array.isArray(b.input)) {
    return normalizeMessages(
      b.input as Array<{ role?: string; content?: unknown }>,
    );
  }
  return [];
}
