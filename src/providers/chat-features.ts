/**
 * What a provider's Chat Completions endpoint takes beyond text, images and
 * tools (Task 125).
 *
 * The model catalogue says what a model can do; this says whether the
 * provider's endpoint takes OpenAI's field for it. The two differ: Z.ai and
 * DeepSeek list structured output for their models, but their endpoints
 * take only `json_object`, not a schema. A provider is listed with what its
 * own documentation states (read 2026-12-23); for any other provider the
 * feature is dropped and declared, because an unknown field value can cost
 * the whole request.
 */

/** The richest `response_format` an endpoint takes. */
export type AnswerFormat = 'json_schema' | 'json_object';

const ANSWER_FORMATS: Readonly<Record<string, AnswerFormat>> = {
  openai: 'json_schema',
  openrouter: 'json_schema',
  together: 'json_schema',
  mistral: 'json_schema',
  fireworks: 'json_schema',
  zai: 'json_object',
  deepseek: 'json_object',
  // Not listed: Groq (no streaming or tools beside a schema), xAI and
  // Perplexity (documented for other endpoints only).
};

/** Endpoints that take an inline PDF as a `file` part. */
const INLINE_PDF: ReadonlySet<string> = new Set(['openai', 'openrouter']);

/** What a Chat Completions request to one model may carry. */
export interface ChatFeatures {
  answerFormat?: AnswerFormat;
  documents: boolean;
}

/**
 * The features of a provider's chat endpoint for one model.
 * @param capable Whether the model has a capability, by its catalogue
 *   record; `otherwise` is the answer when the catalogue does not say.
 */
export function chatFeatures(
  provider: string,
  capable: (
    capability: 'structuredOutput' | 'documents',
    otherwise: boolean,
  ) => boolean,
): ChatFeatures {
  const format = ANSWER_FORMATS[provider];
  // A schema needs a model known to follow one. Plain JSON mode is older
  // and wider spread: only a stated "unsupported" rules it out.
  const answerFormat =
    format !== undefined &&
    capable('structuredOutput', format === 'json_object')
      ? format
      : undefined;
  return {
    ...(answerFormat ? { answerFormat } : {}),
    documents: INLINE_PDF.has(provider) && capable('documents', false),
  };
}
