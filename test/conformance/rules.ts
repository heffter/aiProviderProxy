/**
 * Provider request rules and client response shapes (Task 101).
 *
 * Each function takes a body the gateway produced and returns the rules it
 * breaks, as sentences; an empty list means the body conforms. The rules are
 * the ones a provider answers 400 to, or a client SDK fails to parse, that a
 * translation can get wrong. They are written against the providers' public
 * request formats, not against this gateway's translators, so that a
 * translator cannot agree with itself: the suite runs every translated route
 * through them.
 *
 * `test/conformance/rules.test.ts` proves each rule can fire.
 */

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function list(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

function parsesAsJsonObject(text: unknown): boolean {
  if (typeof text !== 'string') {
    return false;
  }
  try {
    return isObject(JSON.parse(text));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Chat Completions request (OpenAI and the OpenAI-compatible providers)
// ---------------------------------------------------------------------------

const CHAT_ROLES = new Set([
  'system',
  'developer',
  'user',
  'assistant',
  'tool',
]);

/** Rules a Chat Completions request body breaks. */
export function chatRequestViolations(body: unknown): string[] {
  const out: string[] = [];
  if (!isObject(body)) {
    return ['body is not an object'];
  }
  if (!nonEmptyString(body.model)) {
    out.push('model is missing');
  }
  const messages = list(body.messages);
  if (messages.length === 0) {
    out.push('messages is empty');
  }
  // Ids of the tool calls still waiting for their tool message.
  let pending: string[] = [];
  messages.forEach((raw, i) => {
    const at = `messages[${i}]`;
    if (!isObject(raw) || !CHAT_ROLES.has(String(raw.role))) {
      out.push(`${at} has no valid role`);
      return;
    }
    const role = String(raw.role);
    if (role === 'tool') {
      const id = raw.tool_call_id;
      if (!nonEmptyString(id)) {
        out.push(`${at} tool message has no tool_call_id`);
      } else if (!pending.includes(id)) {
        out.push(
          `${at} tool message answers "${id}", which the preceding assistant message did not call (or was answered already)`,
        );
      } else {
        pending = pending.filter((p) => p !== id);
      }
      if (typeof raw.content !== 'string') {
        // Text parts are allowed by OpenAI; images never are.
        const parts = list(raw.content);
        if (
          parts.length === 0 ||
          parts.some((p) => !isObject(p) || p.type !== 'text')
        ) {
          out.push(`${at} tool message content is not text`);
        }
      }
      return;
    }
    if (pending.length > 0) {
      out.push(
        `${at} (${role}) stands between an assistant's tool_calls and their tool messages; unanswered: ${pending.join(', ')}`,
      );
      pending = [];
    }
    if (role === 'assistant') {
      const previous = messages[i - 1];
      if (isObject(previous) && previous.role === 'assistant') {
        out.push(`${at} is a second assistant message in a row`);
      }
      const calls = list(raw.tool_calls);
      if (raw.tool_calls !== undefined && calls.length === 0) {
        out.push(`${at} has an empty tool_calls list`);
      }
      const hasText =
        nonEmptyString(raw.content) ||
        (Array.isArray(raw.content) && raw.content.length > 0);
      if (!hasText && calls.length === 0) {
        out.push(`${at} assistant message has neither content nor tool_calls`);
      }
      const ids: string[] = [];
      calls.forEach((c, j) => {
        const call = isObject(c) ? c : {};
        const fn = isObject(call.function) ? call.function : {};
        if (!nonEmptyString(call.id)) {
          out.push(`${at}.tool_calls[${j}] has no id`);
        } else if (ids.includes(call.id)) {
          out.push(`${at}.tool_calls[${j}] repeats id "${call.id}"`);
        } else {
          ids.push(call.id);
        }
        if (call.type !== 'function') {
          out.push(`${at}.tool_calls[${j}] type is not "function"`);
        }
        if (!nonEmptyString(fn.name)) {
          out.push(`${at}.tool_calls[${j}] has no function name`);
        }
        if (!parsesAsJsonObject(fn.arguments)) {
          out.push(
            `${at}.tool_calls[${j}] arguments is not a JSON object in a string`,
          );
        }
      });
      pending = ids;
      return;
    }
    // system, developer, user
    if (typeof raw.content === 'string') {
      if (role === 'user' && raw.content.length === 0) {
        out.push(`${at} user message is empty`);
      }
    } else {
      const parts = list(raw.content);
      if (parts.length === 0) {
        out.push(`${at} has no content`);
      }
      parts.forEach((p, j) => {
        if (!isObject(p)) {
          out.push(`${at}.content[${j}] is not an object`);
        } else if (p.type === 'text') {
          if (!nonEmptyString(p.text)) {
            out.push(`${at}.content[${j}] is an empty text part`);
          }
        } else if (p.type === 'image_url') {
          const url = isObject(p.image_url) ? p.image_url.url : undefined;
          if (!nonEmptyString(url)) {
            out.push(`${at}.content[${j}] image_url has no url`);
          }
        } else if (p.type === 'file') {
          // OpenAI and OpenRouter: a PDF as a data URL (Task 125).
          const data = isObject(p.file) ? p.file.file_data : undefined;
          if (
            !nonEmptyString(data) ||
            !data.startsWith('data:application/pdf;base64,')
          ) {
            out.push(`${at}.content[${j}] file has no PDF data URL`);
          }
        } else {
          out.push(`${at}.content[${j}] has unknown type "${String(p.type)}"`);
        }
      });
    }
  });
  // Calls of the last assistant message may still be open: that is a request
  // that ends on an assistant turn, which no client here sends.
  if (pending.length > 0) {
    out.push(`tool calls never answered: ${pending.join(', ')}`);
  }

  const tools = body.tools;
  if (tools !== undefined) {
    if (list(tools).length === 0) {
      out.push('tools is present but empty');
    }
    list(tools).forEach((t, i) => {
      const fn = isObject(t) && isObject(t.function) ? t.function : undefined;
      if (!isObject(t) || t.type !== 'function' || !fn) {
        out.push(`tools[${i}] is not a function tool`);
      } else if (!nonEmptyString(fn.name)) {
        out.push(`tools[${i}] has no name`);
      } else if (fn.parameters !== undefined && !isObject(fn.parameters)) {
        out.push(`tools[${i}] parameters is not a schema object`);
      }
    });
  }
  if (body.tool_choice !== undefined && list(tools).length === 0) {
    out.push('tool_choice is set without tools');
  }
  if (body.parallel_tool_calls !== undefined && list(tools).length === 0) {
    out.push('parallel_tool_calls is set without tools');
  }
  if (Array.isArray(body.stop) && body.stop.length > 4) {
    out.push('more than 4 stop strings');
  }
  for (const field of ['max_tokens', 'max_completion_tokens']) {
    const v = body[field];
    if (v !== undefined && !(Number.isInteger(v) && (v as number) > 0)) {
      out.push(`${field} is not a positive integer`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Anthropic Messages request
// ---------------------------------------------------------------------------

/** Rules an Anthropic Messages request body breaks. */
export function anthropicRequestViolations(body: unknown): string[] {
  const out: string[] = [];
  if (!isObject(body)) {
    return ['body is not an object'];
  }
  if (!nonEmptyString(body.model)) {
    out.push('model is missing');
  }
  if (!(Number.isInteger(body.max_tokens) && (body.max_tokens as number) > 0)) {
    out.push('max_tokens is not a positive integer');
  }
  const messages = list(body.messages);
  if (messages.length === 0) {
    out.push('messages is empty');
  }
  if (isObject(messages[0]) && messages[0].role !== 'user') {
    out.push('the first message is not a user message');
  }
  // tool_use ids of the previous assistant message, to be answered next.
  let owed: string[] = [];
  messages.forEach((raw, i) => {
    const at = `messages[${i}]`;
    if (!isObject(raw) || (raw.role !== 'user' && raw.role !== 'assistant')) {
      out.push(`${at} has no valid role`);
      return;
    }
    const previous = messages[i - 1];
    if (isObject(previous) && previous.role === raw.role) {
      // Anthropic merges such turns; a translator that emits them usually
      // also separated a tool_result from its tool_use.
      out.push(`${at} repeats the role of the message before it`);
    }
    const blocks: unknown[] =
      typeof raw.content === 'string'
        ? [{ type: 'text', text: raw.content }]
        : list(raw.content);
    if (blocks.length === 0) {
      out.push(`${at} has no content`);
    }
    const results: string[] = [];
    let sawNonResult = false;
    const uses: string[] = [];
    blocks.forEach((b, j) => {
      const where = `${at}.content[${j}]`;
      if (!isObject(b) || !nonEmptyString(b.type)) {
        out.push(`${where} has no type`);
        return;
      }
      if (b.type === 'tool_result') {
        if (raw.role !== 'user') {
          out.push(`${where} tool_result in an assistant message`);
        }
        if (sawNonResult) {
          out.push(`${where} tool_result comes after other content`);
        }
        if (!nonEmptyString(b.tool_use_id)) {
          out.push(`${where} tool_result has no tool_use_id`);
        } else {
          results.push(b.tool_use_id);
        }
        return;
      }
      sawNonResult = true;
      if (b.type === 'text') {
        if (!nonEmptyString(b.text)) {
          out.push(`${where} is an empty text block`);
        }
      } else if (b.type === 'image') {
        const s = isObject(b.source) ? b.source : {};
        const ok =
          (s.type === 'base64' &&
            nonEmptyString(s.media_type) &&
            nonEmptyString(s.data)) ||
          (s.type === 'url' && nonEmptyString(s.url));
        if (!ok) {
          out.push(`${where} image has no valid source`);
        }
      } else if (b.type === 'tool_use') {
        if (raw.role !== 'assistant') {
          out.push(`${where} tool_use in a user message`);
        }
        if (!nonEmptyString(b.id) || !nonEmptyString(b.name)) {
          out.push(`${where} tool_use has no id or name`);
        } else {
          uses.push(b.id);
        }
        if (!isObject(b.input)) {
          out.push(`${where} tool_use input is not an object`);
        }
      } else if (b.type === 'thinking') {
        if (!nonEmptyString(b.signature)) {
          out.push(`${where} thinking block has no signature`);
        }
      }
    });
    if (raw.role === 'user') {
      const missing = owed.filter((id) => !results.includes(id));
      const extra = results.filter((id) => !owed.includes(id));
      if (missing.length > 0) {
        out.push(`${at} does not answer tool_use ${missing.join(', ')}`);
      }
      if (extra.length > 0) {
        out.push(
          `${at} has a tool_result for ${extra.join(', ')}, which the preceding assistant message did not call`,
        );
      }
      owed = [];
    } else {
      owed = uses;
    }
  });

  const tools = body.tools;
  if (tools !== undefined && list(tools).length === 0) {
    out.push('tools is present but empty');
  }
  list(tools).forEach((t, i) => {
    if (!isObject(t) || !nonEmptyString(t.name)) {
      out.push(`tools[${i}] has no name`);
    } else if (
      (t.type === undefined || t.type === 'custom') &&
      !isObject(t.input_schema)
    ) {
      out.push(`tools[${i}] has no input_schema`);
    }
  });
  if (body.tool_choice !== undefined && list(tools).length === 0) {
    out.push('tool_choice is set without tools');
  }
  if (body.stop_sequences !== undefined) {
    if (list(body.stop_sequences).some((s) => !nonEmptyString(s))) {
      out.push('stop_sequences holds an empty string');
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Gemini generateContent request
// ---------------------------------------------------------------------------

/** Rules a Gemini `generateContent` request body breaks. */
export function geminiRequestViolations(body: unknown): string[] {
  const out: string[] = [];
  if (!isObject(body)) {
    return ['body is not an object'];
  }
  const contents = list(body.contents);
  if (contents.length === 0) {
    out.push('contents is empty');
  }
  // Names of the function calls of the previous model turn, in order.
  let owed: string[] | undefined;
  contents.forEach((raw, i) => {
    const at = `contents[${i}]`;
    if (!isObject(raw) || (raw.role !== 'user' && raw.role !== 'model')) {
      out.push(`${at} has no valid role`);
      return;
    }
    const parts = list(raw.parts);
    if (parts.length === 0) {
      out.push(`${at} has no parts`);
    }
    const calls: string[] = [];
    const responses: string[] = [];
    parts.forEach((p, j) => {
      const where = `${at}.parts[${j}]`;
      if (!isObject(p)) {
        out.push(`${where} is not an object`);
        return;
      }
      if (isObject(p.functionCall)) {
        if (raw.role !== 'model') {
          out.push(`${where} functionCall in a user turn`);
        }
        if (!nonEmptyString(p.functionCall.name)) {
          out.push(`${where} functionCall has no name`);
        } else {
          calls.push(p.functionCall.name);
        }
        if (!isObject(p.functionCall.args)) {
          out.push(`${where} functionCall args is not an object`);
        }
        // Gemini 3 answers 400 when the first call of a turn is unsigned;
        // later parallel calls need none.
        if (calls.length === 1 && !nonEmptyString(p.thoughtSignature)) {
          out.push(
            `${where} first functionCall of the turn has no thoughtSignature`,
          );
        }
      } else if (isObject(p.functionResponse)) {
        if (raw.role !== 'user') {
          out.push(`${where} functionResponse in a model turn`);
        }
        if (!nonEmptyString(p.functionResponse.name)) {
          out.push(`${where} functionResponse has no name`);
        } else {
          responses.push(p.functionResponse.name);
        }
        if (!isObject(p.functionResponse.response)) {
          out.push(`${where} functionResponse.response is not an object`);
        }
      } else if (isObject(p.inlineData)) {
        if (
          !nonEmptyString(p.inlineData.mimeType) ||
          !nonEmptyString(p.inlineData.data)
        ) {
          out.push(`${where} inlineData has no mimeType or data`);
        }
      } else if (isObject(p.fileData)) {
        // Gemini fetches HTTPS addresses only (Task 125).
        if (
          !nonEmptyString(p.fileData.fileUri) ||
          !p.fileData.fileUri.startsWith('https://')
        ) {
          out.push(`${where} fileData has no https fileUri`);
        }
      } else if (typeof p.text !== 'string') {
        out.push(`${where} is of no known kind`);
      }
    });
    if (owed !== undefined) {
      // The turn after a model turn with calls: one response per call, with
      // the call's name, in the call's order.
      if (JSON.stringify(responses) !== JSON.stringify(owed)) {
        out.push(
          `${at} must answer the calls [${owed.join(', ')}] with one functionResponse each, in that order; it has [${responses.join(', ')}]`,
        );
      }
      owed = undefined;
    } else if (responses.length > 0) {
      out.push(`${at} has a functionResponse without a preceding functionCall`);
    }
    if (calls.length > 0) {
      owed = calls;
    }
  });
  if (owed !== undefined) {
    out.push(`function calls never answered: ${owed.join(', ')}`);
  }
  list(body.tools).forEach((t, i) => {
    const decls = isObject(t) ? list(t.functionDeclarations) : [];
    if (decls.length === 0) {
      out.push(`tools[${i}] has no functionDeclarations`);
    }
    decls.forEach((d, j) => {
      if (!isObject(d) || !nonEmptyString(d.name)) {
        out.push(`tools[${i}].functionDeclarations[${j}] has no name`);
      }
    });
  });
  return out;
}

// ---------------------------------------------------------------------------
// Ollama /api/chat request
// ---------------------------------------------------------------------------

/** Rules an Ollama `/api/chat` request body breaks. */
export function ollamaRequestViolations(body: unknown): string[] {
  const out: string[] = [];
  if (!isObject(body)) {
    return ['body is not an object'];
  }
  if (!nonEmptyString(body.model)) {
    out.push('model is missing');
  }
  const messages = list(body.messages);
  if (messages.length === 0) {
    out.push('messages is empty');
  }
  messages.forEach((raw, i) => {
    const at = `messages[${i}]`;
    if (!isObject(raw) || !CHAT_ROLES.has(String(raw.role))) {
      out.push(`${at} has no valid role`);
      return;
    }
    if (typeof raw.content !== 'string') {
      out.push(`${at} content is not a string`);
    }
    list(raw.tool_calls).forEach((c, j) => {
      const fn = isObject(c) && isObject(c.function) ? c.function : {};
      if (!nonEmptyString(fn.name)) {
        out.push(`${at}.tool_calls[${j}] has no function name`);
      }
      // Ollama takes the arguments as an object, not as a JSON string.
      if (!isObject(fn.arguments)) {
        out.push(`${at}.tool_calls[${j}] arguments is not an object`);
      }
    });
    if (raw.role === 'tool') {
      const before = messages
        .slice(0, i)
        .reverse()
        .find((m) => isObject(m) && m.role !== 'tool');
      if (!isObject(before) || list(before.tool_calls).length === 0) {
        out.push(`${at} tool message does not follow an assistant tool call`);
      }
    }
  });
  return out;
}

// ---------------------------------------------------------------------------
// Client-visible responses
// ---------------------------------------------------------------------------

const ANTHROPIC_STOPS = new Set([
  'end_turn',
  'max_tokens',
  'stop_sequence',
  'tool_use',
  'pause_turn',
  'refusal',
]);

/** What an Anthropic SDK needs of a non-streamed message. */
export function anthropicMessageViolations(body: unknown): string[] {
  const out: string[] = [];
  if (!isObject(body)) {
    return ['body is not an object'];
  }
  if (body.type !== 'message' || body.role !== 'assistant') {
    out.push('not an assistant message');
  }
  if (!nonEmptyString(body.model)) {
    out.push('model is missing');
  }
  if (!ANTHROPIC_STOPS.has(String(body.stop_reason))) {
    out.push(
      `stop_reason "${String(body.stop_reason)}" is not one Anthropic sends`,
    );
  }
  const blocks = list(body.content);
  blocks.forEach((b, i) => {
    if (!isObject(b)) {
      out.push(`content[${i}] is not an object`);
    } else if (b.type === 'tool_use') {
      if (
        !nonEmptyString(b.id) ||
        !nonEmptyString(b.name) ||
        !isObject(b.input)
      ) {
        out.push(`content[${i}] tool_use lacks id, name or an input object`);
      }
    } else if (b.type === 'text') {
      if (typeof b.text !== 'string') {
        out.push(`content[${i}] text block has no text`);
      }
    } else if (b.type !== 'thinking' && b.type !== 'redacted_thinking') {
      out.push(`content[${i}] has unknown type "${String(b.type)}"`);
    }
  });
  const hasToolUse = blocks.some((b) => isObject(b) && b.type === 'tool_use');
  if (hasToolUse !== (body.stop_reason === 'tool_use')) {
    out.push('stop_reason and tool_use blocks disagree');
  }
  const usage = isObject(body.usage) ? body.usage : {};
  if (
    !Number.isInteger(usage.input_tokens) ||
    !Number.isInteger(usage.output_tokens)
  ) {
    out.push('usage lacks input_tokens or output_tokens');
  }
  return out;
}

const CHAT_FINISHES = new Set([
  'stop',
  'length',
  'tool_calls',
  'content_filter',
  'function_call',
]);

/** What an OpenAI SDK needs of a non-streamed chat completion. */
export function chatCompletionViolations(body: unknown): string[] {
  const out: string[] = [];
  if (!isObject(body)) {
    return ['body is not an object'];
  }
  if (body.object !== 'chat.completion') {
    out.push('object is not "chat.completion"');
  }
  const choice = list(body.choices)[0];
  if (!isObject(choice) || !isObject(choice.message)) {
    return [...out, 'choices[0].message is missing'];
  }
  if (!CHAT_FINISHES.has(String(choice.finish_reason))) {
    out.push(
      `finish_reason "${String(choice.finish_reason)}" is not one OpenAI sends`,
    );
  }
  const message = choice.message;
  if (message.role !== 'assistant') {
    out.push('message role is not assistant');
  }
  const calls = list(message.tool_calls);
  calls.forEach((c, i) => {
    const fn = isObject(c) && isObject(c.function) ? c.function : {};
    if (!isObject(c) || !nonEmptyString(c.id) || c.type !== 'function') {
      out.push(`tool_calls[${i}] lacks an id or type "function"`);
    }
    if (!nonEmptyString(fn.name) || !parsesAsJsonObject(fn.arguments)) {
      out.push(`tool_calls[${i}] lacks a name or JSON arguments`);
    }
  });
  if (calls.length > 0 !== (choice.finish_reason === 'tool_calls')) {
    out.push('finish_reason and tool_calls disagree');
  }
  if (calls.length === 0 && typeof message.content !== 'string') {
    out.push('message has neither content nor tool_calls');
  }
  const usage = isObject(body.usage) ? body.usage : {};
  const p = usage.prompt_tokens;
  const c = usage.completion_tokens;
  if (!Number.isInteger(p) || !Number.isInteger(c)) {
    out.push('usage lacks prompt_tokens or completion_tokens');
  } else if (usage.total_tokens !== (p as number) + (c as number)) {
    out.push('usage.total_tokens is not the sum of prompt and completion');
  }
  const cached = isObject(usage.prompt_tokens_details)
    ? usage.prompt_tokens_details.cached_tokens
    : undefined;
  if (typeof cached === 'number' && typeof p === 'number' && cached > p) {
    out.push('cached_tokens exceeds prompt_tokens');
  }
  return out;
}

/** What an OpenAI SDK needs of a non-streamed Responses object. */
export function responsesObjectViolations(body: unknown): string[] {
  const out: string[] = [];
  if (!isObject(body)) {
    return ['body is not an object'];
  }
  if (body.object !== 'response') {
    out.push('object is not "response"');
  }
  if (!['completed', 'incomplete', 'failed'].includes(String(body.status))) {
    out.push(`status "${String(body.status)}" is not a final status`);
  }
  list(body.output).forEach((item, i) => {
    if (!isObject(item)) {
      out.push(`output[${i}] is not an object`);
    } else if (item.type === 'function_call') {
      if (
        !nonEmptyString(item.call_id) ||
        !nonEmptyString(item.name) ||
        !parsesAsJsonObject(item.arguments)
      ) {
        out.push(
          `output[${i}] function_call lacks call_id, name or JSON arguments`,
        );
      }
    } else if (item.type === 'message') {
      if (item.role !== 'assistant' || list(item.content).length === 0) {
        out.push(`output[${i}] message has no assistant content`);
      }
    } else if (item.type !== 'reasoning') {
      out.push(`output[${i}] has unknown type "${String(item.type)}"`);
    }
  });
  const usage = isObject(body.usage) ? body.usage : {};
  if (
    !Number.isInteger(usage.input_tokens) ||
    !Number.isInteger(usage.output_tokens)
  ) {
    out.push('usage lacks input_tokens or output_tokens');
  }
  return out;
}

// ---------------------------------------------------------------------------
// Client-visible streams
// ---------------------------------------------------------------------------

/** One SSE record: its `event:` name, if any, and its parsed `data:`. */
export interface SseRecord {
  event?: string;
  data: unknown;
}

/** Split an SSE transcript into records; `[DONE]` stays a string. */
export function parseSse(text: string): SseRecord[] {
  const records: SseRecord[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    let event: string | undefined;
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) {
        event = line.slice('event:'.length).trim();
      } else if (line.startsWith('data:')) {
        data.push(line.slice('data:'.length).trim());
      }
    }
    if (data.length === 0) {
      continue;
    }
    const joined = data.join('\n');
    let parsed: unknown = joined;
    try {
      parsed = JSON.parse(joined);
    } catch {
      // `[DONE]` and anything else that is not JSON stays text.
    }
    records.push({ ...(event !== undefined ? { event } : {}), data: parsed });
  }
  return records;
}

/** What an Anthropic SDK needs of a Messages event stream. */
export function anthropicStreamViolations(records: SseRecord[]): string[] {
  const out: string[] = [];
  const types = records.map((r) =>
    isObject(r.data) ? String(r.data.type) : '',
  );
  if (types[0] !== 'message_start') {
    out.push('the stream does not start with message_start');
  }
  if (types[types.length - 1] !== 'message_stop') {
    out.push('the stream does not end with message_stop');
  }
  let open: { index: number; type: string } | undefined;
  let nextIndex = 0;
  let sawToolUse = false;
  let stopReason: string | undefined;
  let outputTokens: unknown;
  for (const r of records) {
    const d = isObject(r.data) ? r.data : {};
    if (r.event !== undefined && r.event !== d.type) {
      out.push(
        `event name "${r.event}" differs from data.type "${String(d.type)}"`,
      );
    }
    switch (d.type) {
      case 'content_block_start': {
        const block = isObject(d.content_block) ? d.content_block : {};
        if (open) {
          out.push(
            `block ${String(d.index)} starts while block ${open.index} is open`,
          );
        }
        if (d.index !== nextIndex) {
          out.push(
            `block index ${String(d.index)} is not the next index ${nextIndex}`,
          );
        }
        nextIndex += 1;
        open = { index: Number(d.index), type: String(block.type) };
        if (block.type === 'tool_use') {
          sawToolUse = true;
          if (!nonEmptyString(block.id) || !nonEmptyString(block.name)) {
            out.push('a tool_use block starts without id or name');
          }
        }
        break;
      }
      case 'content_block_delta': {
        const delta = isObject(d.delta) ? d.delta : {};
        if (!open || open.index !== d.index) {
          out.push(
            `a delta arrives for block ${String(d.index)}, which is not open`,
          );
          break;
        }
        const fits =
          (open.type === 'text' && delta.type === 'text_delta') ||
          (open.type === 'tool_use' && delta.type === 'input_json_delta') ||
          (open.type === 'thinking' &&
            (delta.type === 'thinking_delta' ||
              delta.type === 'signature_delta'));
        if (!fits) {
          out.push(`a ${String(delta.type)} arrives in a ${open.type} block`);
        }
        break;
      }
      case 'content_block_stop':
        if (!open || open.index !== d.index) {
          out.push(`block ${String(d.index)} stops without being open`);
        }
        open = undefined;
        break;
      case 'message_delta': {
        const delta = isObject(d.delta) ? d.delta : {};
        stopReason = String(delta.stop_reason);
        outputTokens = isObject(d.usage) ? d.usage.output_tokens : undefined;
        if (open) {
          out.push('message_delta arrives while a block is open');
        }
        break;
      }
      default:
        break;
    }
  }
  if (stopReason === undefined) {
    out.push('no message_delta with a stop_reason');
  } else if (!ANTHROPIC_STOPS.has(stopReason)) {
    out.push(`stop_reason "${stopReason}" is not one Anthropic sends`);
  } else if (sawToolUse !== (stopReason === 'tool_use')) {
    out.push('stop_reason and tool_use blocks disagree');
  }
  if (!Number.isInteger(outputTokens)) {
    out.push('the final message_delta carries no output_tokens');
  }
  return out;
}

/** What an OpenAI SDK needs of a chat completion chunk stream. */
export function chatStreamViolations(records: SseRecord[]): string[] {
  const out: string[] = [];
  if (records[records.length - 1]?.data !== '[DONE]') {
    out.push('the stream does not end with [DONE]');
  }
  const chunks = records
    .map((r) => r.data)
    .filter((d): d is Json => isObject(d));
  if (chunks.some((c) => c.object !== 'chat.completion.chunk')) {
    out.push('a chunk is not a chat.completion.chunk');
  }
  let finish: string | undefined;
  let usage: Json | undefined;
  const started = new Set<number>();
  const args = new Map<number, string>();
  for (const chunk of chunks) {
    if (isObject(chunk.usage)) {
      usage = chunk.usage;
    }
    const choice = list(chunk.choices)[0];
    if (!isObject(choice)) {
      continue;
    }
    if (finish !== undefined) {
      out.push('a choice arrives after the finish_reason');
    }
    if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
      finish = String(choice.finish_reason);
    }
    const delta = isObject(choice.delta) ? choice.delta : {};
    for (const raw of list(delta.tool_calls)) {
      const call = isObject(raw) ? raw : {};
      const fn = isObject(call.function) ? call.function : {};
      const index = Number(call.index);
      if (!Number.isInteger(index)) {
        out.push('a tool call delta has no index');
        continue;
      }
      if (!started.has(index)) {
        if (!nonEmptyString(call.id) || !nonEmptyString(fn.name)) {
          out.push(`tool call ${index} starts without id or name`);
        }
        started.add(index);
      }
      args.set(index, (args.get(index) ?? '') + String(fn.arguments ?? ''));
    }
  }
  for (const [index, text] of args) {
    if (!parsesAsJsonObject(text)) {
      out.push(
        `the argument deltas of tool call ${index} do not add up to a JSON object`,
      );
    }
  }
  if (finish === undefined) {
    out.push('no chunk carries a finish_reason');
  } else if (!CHAT_FINISHES.has(finish)) {
    out.push(`finish_reason "${finish}" is not one OpenAI sends`);
  } else if (started.size > 0 !== (finish === 'tool_calls')) {
    out.push('finish_reason and tool call deltas disagree');
  }
  if (
    !usage ||
    !Number.isInteger(usage.prompt_tokens) ||
    !Number.isInteger(usage.completion_tokens)
  ) {
    out.push('no chunk carries usage');
  }
  return out;
}

/** What an OpenAI SDK (and Codex) needs of a Responses event stream. */
export function responsesStreamViolations(records: SseRecord[]): string[] {
  const out: string[] = [];
  const types = records.map((r) =>
    isObject(r.data) ? String(r.data.type) : '',
  );
  if (types[0] !== 'response.created') {
    out.push('the stream does not start with response.created');
  }
  const last = records[records.length - 1];
  const lastData = last && isObject(last.data) ? last.data : {};
  if (
    lastData.type !== 'response.completed' &&
    lastData.type !== 'response.incomplete'
  ) {
    out.push('the stream does not end with response.completed');
  }
  const final = isObject(lastData.response) ? lastData.response : {};
  const usage = isObject(final.usage) ? final.usage : {};
  if (
    !Number.isInteger(usage.input_tokens) ||
    !Number.isInteger(usage.output_tokens)
  ) {
    out.push('the final event carries no usage');
  }
  for (const r of records) {
    const d = isObject(r.data) ? r.data : {};
    if (r.event !== undefined && r.event !== d.type) {
      out.push(
        `event name "${r.event}" differs from data.type "${String(d.type)}"`,
      );
    }
  }
  // Every function call announced must be completed with JSON arguments, and
  // its argument deltas must add up to them.
  const deltas = new Map<string, string>();
  for (const r of records) {
    const d = isObject(r.data) ? r.data : {};
    if (d.type === 'response.function_call_arguments.delta') {
      const key = String(d.item_id ?? d.output_index);
      deltas.set(key, (deltas.get(key) ?? '') + String(d.delta ?? ''));
    }
    if (d.type === 'response.function_call_arguments.done') {
      const key = String(d.item_id ?? d.output_index);
      if (!parsesAsJsonObject(d.arguments)) {
        out.push(`function call ${key} is done without JSON arguments`);
      } else if (deltas.has(key) && deltas.get(key) !== d.arguments) {
        out.push(
          `the argument deltas of function call ${key} differ from its final arguments`,
        );
      }
    }
  }
  list(final.output).forEach((item, i) => {
    if (
      isObject(item) &&
      item.type === 'function_call' &&
      (!nonEmptyString(item.call_id) || !parsesAsJsonObject(item.arguments))
    ) {
      out.push(
        `final output[${i}] function_call lacks call_id or JSON arguments`,
      );
    }
  });
  return out;
}
