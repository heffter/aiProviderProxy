/**
 * Canonical-to-canonical rewrites that several writers need (Task 110).
 *
 * A target's limits are applied to the canonical request before it is
 * written, so that every writer for a target with the same limit behaves
 * the same and the limit is handled, and declared, in one place.
 */

import type {
  CanonImagePart,
  CanonPart,
  CanonRequest,
  CanonToolResultPart,
  CanonTurn,
} from './model.js';

/** Declared when a tool result's images were moved to the user message. */
export const TOOL_RESULT_IMAGES_TRANSFORM = 'tool_result_images(moved)';
/** Starts the text of a tool result the client marked as failed. */
export const TOOL_ERROR_PREFIX = '[tool error] ';
/** Stands in a tool result for images that moved to the user message. */
export const TOOL_IMAGE_NOTE = '[image attached in the following user message]';

/** One tool result as text, and the images it held. */
function flatten(part: CanonToolResultPart): {
  part: CanonToolResultPart;
  images: CanonImagePart[];
} {
  const texts: string[] = [];
  const images: CanonImagePart[] = [];
  for (const inner of part.parts) {
    if (inner.type === 'text') {
      texts.push(inner.text);
    } else if (inner.type === 'image') {
      images.push({ type: 'image', source: inner.source });
    } else if ('raw' in inner) {
      // Kept as JSON so nothing disappears silently.
      texts.push(JSON.stringify(inner.raw));
    }
  }
  let text = texts.join('\n');
  if (images.length > 0) {
    text = text.length > 0 ? `${text}\n${TOOL_IMAGE_NOTE}` : TOOL_IMAGE_NOTE;
  }
  if (part.isError) {
    // The target has no error flag; the model must still be told.
    text = `${TOOL_ERROR_PREFIX}${text}`.trimEnd();
  }
  const { isError: _flag, ...rest } = part;
  return { part: { ...rest, parts: [{ type: 'text', text }] }, images };
}

/**
 * For targets whose tool results are text only (Chat Completions, Gemini,
 * Ollama as aipp writes them): every tool result becomes one text part.
 *
 * - Its images move to the user turn that follows: to the head of the same
 *   turn when that turn says something itself, else to the head of the
 *   next user turn, else to a user turn of their own placed before the
 *   next turn of another role. Nothing is placed between the results of
 *   one round of tool calls.
 * - An error flag becomes a prefix of the text.
 * - In each turn the results stand before the turn's own parts, because
 *   these targets want the results directly after the calls (Task 97).
 *
 * @returns The rewritten request, and whether any image was moved; the
 *   caller declares {@link TOOL_RESULT_IMAGES_TRANSFORM} then.
 */
export function flattenToolResults(request: CanonRequest): {
  request: CanonRequest;
  movedImages: boolean;
} {
  const turns: CanonTurn[] = [];
  let held: CanonPart[] = [];
  let movedImages = false;
  const flush = (): void => {
    if (held.length > 0) {
      turns.push({ role: 'user', parts: held });
      held = [];
    }
  };
  for (const turn of request.turns) {
    if (turn.role !== 'user') {
      flush();
    }
    if (turn.bare) {
      if (turn.role === 'user' && held.length > 0) {
        turns.push({ role: 'user', parts: [...held, ...turn.parts] });
        held = [];
      } else {
        turns.push(turn);
      }
      continue;
    }
    const results: CanonPart[] = [];
    const own: CanonPart[] = [];
    for (const part of turn.parts) {
      if (part.type !== 'tool_result') {
        own.push(part);
        continue;
      }
      const flat = flatten(part);
      results.push(flat.part);
      if (flat.images.length > 0) {
        movedImages = true;
        held.push(...flat.images);
      }
    }
    // Only text and images are said by the turn itself on these targets.
    const speaks = own.some((p) => p.type === 'text' || p.type === 'image');
    if (turn.role === 'user' && speaks) {
      turns.push({ role: 'user', parts: [...results, ...held, ...own] });
      held = [];
    } else if (results.length > 0 || own.length > 0) {
      turns.push({ role: turn.role, parts: [...results, ...own] });
    }
  }
  flush();
  return { request: { ...request, turns }, movedImages };
}
