/** Excerpts long string fields of a turn's action results for an evaluator
 * prompt with a marker naming where the complete value lives; structure, keys,
 * status and receipts stay exact and the stored results are not changed. */

import type { ActionResult } from "@elizaos/core";
import {
  isPlainObject,
  tailWellFormed,
  truncateWellFormed,
} from "@elizaos/core";

/** Longest string field an evaluator prompt carries verbatim. */
const EVALUATOR_ACTION_RESULT_FIELD_CHARS = 3_000;
const TAIL_CHARS = 1_000;

function excerpt(text: string, reference: string): string {
  if (text.length <= EVALUATOR_ACTION_RESULT_FIELD_CHARS) return text;
  const head = truncateWellFormed(
    text,
    EVALUATOR_ACTION_RESULT_FIELD_CHARS - TAIL_CHARS,
  );
  const tail = tailWellFormed(text, TAIL_CHARS);
  return `${head}\n[${text.length - head.length - tail.length} of ${text.length} characters omitted from this excerpt; ${reference}]\n${tail}`;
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
  // A cycle keeps its original reference; model projection rejects it.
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

/** Where an excerpt's marker says the complete value lives. */
export const evaluatorActionResultReference = (messageId: string | undefined) =>
  `the complete value stays in the stored action results of message ${messageId ?? "(unknown)"}`;

/** Excerpt long string fields of the turn's action results for an evaluator. */
export function boundEvaluatorActionResults(
  results: readonly ActionResult[],
  messageId: string | undefined,
): ActionResult[] {
  const reference = evaluatorActionResultReference(messageId);
  const copies = new WeakMap<object, unknown>();
  return results.map(
    (result) => bound(result, reference, copies) as ActionResult,
  );
}
