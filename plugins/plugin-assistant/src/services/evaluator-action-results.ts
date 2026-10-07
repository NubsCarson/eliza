/**
 * Bounded action results for post-turn evaluator prompts. Evaluators judge
 * outcomes, status and receipts; they never need a fetched body verbatim (live:
 * a WEB_FETCH of GitHub releases JSON made one background call 80K tokens and
 * hit the provider's per-minute limit). Each long string keeps a head and tail
 * with an explicit marker naming what was omitted and where the complete value
 * lives. Structure, keys, status and receipts stay exact; the stored results
 * themselves are never changed.
 */

import type { ActionResult } from "@elizaos/core";
import { isPlainObject } from "@elizaos/core";

/** Longest string field an evaluator prompt carries verbatim. */
export const EVALUATOR_ACTION_RESULT_FIELD_CHARS = 3_000;
const TAIL_CHARS = 1_000;

function excerpt(text: string, reference: string): string {
  if (text.length <= EVALUATOR_ACTION_RESULT_FIELD_CHARS) return text;
  let headEnd = EVALUATOR_ACTION_RESULT_FIELD_CHARS - TAIL_CHARS;
  let tailStart = text.length - TAIL_CHARS;
  // Never split a surrogate pair at either cut.
  if (/[\uD800-\uDBFF]/.test(text[headEnd - 1] ?? "")) headEnd--;
  if (/[\uDC00-\uDFFF]/.test(text[tailStart] ?? "")) tailStart++;
  return `${text.slice(0, headEnd)}\n[${tailStart - headEnd} of ${text.length} characters omitted from this excerpt; ${reference}]\n${text.slice(tailStart)}`;
}

function bound(
  value: unknown,
  reference: string,
  copies: WeakMap<object, unknown>,
): unknown {
  if (typeof value === "string") return excerpt(value, reference);
  if (!Array.isArray(value) && !isPlainObject(value)) return value;
  const known = copies.get(value);
  if (known !== undefined) return known;
  // A cycle keeps its original reference; model projection serializes it.
  copies.set(value, value);
  const copy = Array.isArray(value)
    ? value.map((item) => bound(item, reference, copies))
    : Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          bound(item, reference, copies),
        ]),
      );
  copies.set(value, copy);
  return copy;
}

/** Excerpt long string fields of the turn's action results for an evaluator. */
export function boundEvaluatorActionResults(
  results: readonly ActionResult[],
  messageId: string | undefined,
): ActionResult[] {
  const reference = `the complete value stays in the stored action results of message ${messageId ?? "(unknown)"}`;
  const copies = new WeakMap<object, unknown>();
  return results.map(
    (result) => bound(result, reference, copies) as ActionResult,
  );
}
