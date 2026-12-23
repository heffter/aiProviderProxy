/**
 * The canonical request model (Task 110, decision D-024).
 *
 * Every translated request passes through this form: a reader turns a
 * client's request (Anthropic Messages, Chat Completions, Responses) into
 * it, and a writer turns it into one upstream protocol's body. It holds what
 * the client said, in the client's order; the rules of a target (where tool
 * results must stand, how turns are merged) live in that target's writer.
 *
 * A part or control this model has no field for is kept under the name the
 * client gave it (`other` parts, `extras`), so a writer that cannot carry it
 * can still say which one it dropped.
 */

/** The client protocol a request was read from. */
export type CanonSource =
  'anthropic_messages' | 'openai_chat' | 'openai_responses';

/** Bytes a part refers to: inline, or at an address. */
export type CanonBinary =
  /** `mediaType` is absent when the client named none. */
  | { kind: 'base64'; data: string; mediaType?: string }
  | { kind: 'url'; url: string };

/** Text the model reads or wrote. */
export interface CanonTextPart {
  type: 'text';
  text: string;
  /** The client asked for a cache breakpoint here. */
  cache?: boolean;
}

/** An image. */
export interface CanonImagePart {
  type: 'image';
  source: CanonBinary;
  cache?: boolean;
}

/**
 * A document, such as a PDF. `source` is set when the bytes are in the
 * request; a document known only by a provider's file id has none.
 */
export interface CanonDocumentPart {
  type: 'document';
  /** The client's name for the part: `document`, `file`, `input_file`. */
  name: string;
  source?: CanonBinary;
  /** The file's name, when the client gave one. */
  filename?: string;
  raw: unknown;
  cache?: boolean;
}

/** A tool call the model made in an earlier turn. */
export interface CanonToolCallPart {
  type: 'tool_call';
  id: string;
  name: string;
  /** The arguments as a value. */
  input: unknown;
  /**
   * The arguments as the client sent them, when it sent text (Chat,
   * Responses). A writer that sends text sends this, unchanged.
   */
  argumentsText?: string;
  cache?: boolean;
}

/** The result of a tool call, with its own parts. */
export interface CanonToolResultPart {
  type: 'tool_result';
  callId: string;
  /** The tool's name, when the client stated it with the result. */
  name?: string;
  /** Text and images, and `other` for anything else the client put in. */
  parts: CanonPart[];
  /** The client marked the result as a failure. */
  isError?: boolean;
  cache?: boolean;
}

/**
 * The model's reasoning from an earlier turn. Opaque: it belongs to the
 * vendor that produced it (`issuer`) and means nothing to another one.
 */
export interface CanonThinkingPart {
  type: 'thinking';
  /** The client's name for it: `thinking`, `redacted_thinking`, `reasoning`. */
  name: string;
  issuer: CanonSource;
  raw: unknown;
  cache?: boolean;
}

/** A part this model has no type for, kept under the client's name. */
export interface CanonOtherPart {
  type: 'other';
  name: string;
  raw: unknown;
  cache?: boolean;
}

export type CanonPart =
  | CanonTextPart
  | CanonImagePart
  | CanonDocumentPart
  | CanonToolCallPart
  | CanonToolResultPart
  | CanonThinkingPart
  | CanonOtherPart;

/** One turn of the conversation. */
export interface CanonTurn {
  /** `system` is an instruction placed inside the conversation. */
  role: 'user' | 'assistant' | 'system';
  parts: CanonPart[];
  /**
   * The client wrote the content as a bare string, not a list of parts.
   * Kept because the two are not the same on the wire: an empty string is a
   * message, an empty list is none.
   */
  bare?: boolean;
}

/** A tool the client offers. */
export type CanonTool =
  | {
      kind: 'function';
      name: string;
      description?: string;
      /** JSON Schema of the arguments, as sent. */
      schema?: unknown;
      strict?: boolean;
      cache?: boolean;
    }
  /**
   * A tool a vendor defines or runs itself (Anthropic's `bash_...`, an
   * OpenAI hosted tool). It has no schema to send to another vendor.
   */
  | { kind: 'vendor'; vendor: CanonSource; type: string; raw: unknown };

/** How the model may use the tools. */
export type CanonToolChoice =
  { mode: 'auto' | 'required' | 'none' } | { mode: 'tool'; name: string };

/** A control named as the client named it, for reports of what was dropped. */
export interface CanonNamed {
  /** The client's field name, e.g. `output_config`, `reasoning_effort`. */
  label: string;
}

/** What the client asked of the model's reasoning. */
export interface CanonReasoning extends CanonNamed {
  /** A level, where the client gave one (`low` ... `xhigh`). */
  effort?: string;
  /** The control as the client sent it. */
  raw: unknown;
}

/** The form the client wants the answer in. */
export interface CanonOutput extends CanonNamed {
  kind: 'json_schema' | 'json_object' | 'other';
  /** The JSON Schema, for `json_schema`. */
  schema?: unknown;
  /** The client's name for the schema (Chat, Responses). */
  name?: string;
  description?: string;
  strict?: boolean;
  raw: unknown;
}

/** A control with no canonical field. */
export interface CanonExtra extends CanonNamed {
  value: unknown;
}

/** A request, as the client stated it. */
export interface CanonRequest {
  source: CanonSource;
  /** Instructions given outside the conversation, in order. */
  system: CanonTextPart[];
  turns: CanonTurn[];
  tools: CanonTool[];
  toolChoice?: CanonToolChoice;
  /** False when the client forbade several tool calls in one turn. */
  parallelToolCalls?: boolean;
  maxOutputTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  stop: string[];
  /** The client's name for the stop strings: `stop_sequences`, `stop`. */
  stopLabel: string;
  reasoning?: CanonReasoning;
  output?: CanonOutput;
  stream: boolean;
  /** Controls with no canonical field, in a fixed order per reader. */
  extras: CanonExtra[];
}

/** A writer's result: the body, and what it could not carry. */
export interface Written<Body> {
  body: Body;
  /** Entries for `x-aipp-transform`, e.g. `document(dropped)`. */
  transforms: string[];
}

/** Declared when Anthropic-defined tools were left out of the request. */
export const ANTHROPIC_TOOLS_TRANSFORM = 'anthropic_tools(dropped)';
/** Declared when OpenAI hosted tools were left out of the request. */
export const HOSTED_TOOLS_TRANSFORM = 'hosted_tools(dropped)';
/**
 * Declared when the client forbade parallel tool calls and the target has
 * no such setting.
 */
export const PARALLEL_CALLS_TRANSFORM = 'parallel_tool_calls(dropped)';

/**
 * The entries that declare the vendor-defined tools a writer left out: one
 * per vendor, however many tools.
 */
export function vendorToolTransforms(tools: readonly CanonTool[]): string[] {
  const vendors = new Set<CanonSource>();
  for (const tool of tools) {
    if (tool.kind === 'vendor') {
      vendors.add(tool.vendor);
    }
  }
  return [
    ...(vendors.has('anthropic_messages') ? [ANTHROPIC_TOOLS_TRANSFORM] : []),
    ...(vendors.has('openai_responses') || vendors.has('openai_chat')
      ? [HOSTED_TOOLS_TRANSFORM]
      : []),
  ];
}

const DATA_URL = /^data:([^;,]+);base64,(.*)$/s;

/**
 * A URL as a binary source: a base64 data URL as its bytes, any other URL
 * as an address. {@link binaryToUrl} gives the same text back.
 */
export function binaryFromUrl(url: string): CanonBinary {
  const data = DATA_URL.exec(url);
  return data
    ? { kind: 'base64', mediaType: data[1], data: data[2] }
    : { kind: 'url', url };
}

/**
 * The bytes a file field refers to: a data URL or a web address. Anything
 * else (bare base64, a provider's own reference) names no media type and is
 * no address, so it is not a source another provider can be given.
 */
export function fileSource(value: unknown): CanonBinary | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const source = binaryFromUrl(value);
  return source.kind === 'base64' || /^https?:\/\//i.test(source.url)
    ? source
    : undefined;
}

/** Whether a source is a PDF sent inline. */
export function isInlinePdf(
  source: CanonBinary | undefined,
): source is Extract<CanonBinary, { kind: 'base64' }> {
  return source?.kind === 'base64' && source.mediaType === 'application/pdf';
}

/** Whether a source is an address a provider can be asked to fetch. */
export function isHttpsUrl(
  source: CanonBinary | undefined,
): source is Extract<CanonBinary, { kind: 'url' }> {
  return source?.kind === 'url' && /^https:\/\//i.test(source.url);
}

/**
 * Declared when an image at a web address was written into the text as its
 * address, because the target cannot fetch it.
 */
export const REMOTE_IMAGE_TRANSFORM = 'remote_image(as_text)';

/**
 * A binary source as one URL, inline bytes as a data URL.
 * @param fallbackType The media type to state when the client named none.
 */
export function binaryToUrl(source: CanonBinary, fallbackType: string): string {
  return source.kind === 'url'
    ? source.url
    : `data:${source.mediaType ?? fallbackType};base64,${source.data}`;
}

/**
 * The name a part that could not be written is reported under: the
 * client's own name for it where the model keeps one, else its type.
 */
export function partLabel(part: CanonPart): string {
  return part.type === 'document' ||
    part.type === 'thinking' ||
    part.type === 'other'
    ? part.name
    : part.type;
}

/** The text of a list of parts, text parts only. */
export function textOfParts(parts: readonly CanonPart[], joiner = ''): string {
  return parts
    .filter((p): p is CanonTextPart => p.type === 'text')
    .map((p) => p.text)
    .join(joiner);
}
