/**
 * What a request needs from the model that serves it (Task 109).
 *
 * Read from the request body of any of the three client surfaces. The
 * routing engine keeps a request on models whose catalogue record shows
 * these capabilities.
 */

/** The capabilities a request cannot be served without. */
export interface RequestFeatures {
  tools: boolean;
  reasoning: boolean;
  /** Image input: Anthropic `image`, Chat `image_url`, Responses `input_image`. */
  vision: boolean;
  /** Document input: Anthropic `document`, Chat `file`, Responses `input_file`. */
  documents: boolean;
  /** An answer constrained to a JSON schema. */
  structuredOutput: boolean;
}

const IMAGE_PARTS = new Set(['image', 'image_url', 'input_image']);
const DOCUMENT_PARTS = new Set(['document', 'file', 'input_file']);

/**
 * How deep nested content is followed. Each list and each part counts one
 * level: messages, a message, its parts, a part, the content of a tool
 * result, a part of that. Eight covers a tool result nested once more.
 */
const MAX_DEPTH = 8;

function scan(
  value: unknown,
  found: { vision: boolean; documents: boolean },
  depth: number,
): void {
  if (depth > MAX_DEPTH || (found.vision && found.documents)) {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      scan(item, found, depth + 1);
    }
    return;
  }
  if (value === null || typeof value !== 'object') {
    return;
  }
  const part = value as {
    type?: unknown;
    content?: unknown;
    output?: unknown;
  };
  if (typeof part.type === 'string') {
    if (IMAGE_PARTS.has(part.type)) {
      found.vision = true;
    } else if (DOCUMENT_PARTS.has(part.type)) {
      found.documents = true;
    }
  }
  // A message's parts, or the content of a tool result.
  if (part.content !== undefined && typeof part.content !== 'string') {
    scan(part.content, found, depth + 1);
  }
  // Responses puts what a tool returned under another name (Task 144).
  if (part.output !== undefined && typeof part.output !== 'string') {
    scan(part.output, found, depth + 1);
  }
}

/** Whether a reasoning setting asks for reasoning, not for none. */
function asksToReason(setting: unknown): boolean {
  if (setting === undefined || setting === null || setting === 'none') {
    return false;
  }
  const s = setting as { type?: unknown; effort?: unknown };
  return s.type !== 'disabled' && s.effort !== 'none';
}

const isJsonSchema = (format: unknown): boolean =>
  format !== null &&
  typeof format === 'object' &&
  (format as { type?: unknown }).type === 'json_schema';

/** The features a request body asks for. */
export function requestFeatures(
  body: Record<string, unknown>,
): RequestFeatures {
  const found = { vision: false, documents: false };
  scan(body.messages, found, 0);
  scan(body.input, found, 0);
  const outputConfig = body.output_config as { format?: unknown } | undefined;
  const text = body.text as { format?: unknown } | undefined;
  return {
    tools: Array.isArray(body.tools) && body.tools.length > 0,
    reasoning:
      asksToReason(body.thinking) ||
      asksToReason(body.reasoning) ||
      asksToReason(body.reasoning_effort),
    vision: found.vision,
    documents: found.documents,
    structuredOutput:
      isJsonSchema(body.response_format) ||
      isJsonSchema(text?.format) ||
      isJsonSchema(outputConfig?.format) ||
      isJsonSchema(body.output_format),
  };
}
