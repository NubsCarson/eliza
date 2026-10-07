/**
 * Lossless model-facing receipt citations. Receipt IDs are runtime-issued, but
 * the shared credential-shape pass can still match inside one: a
 * `<request uuid>:<resource uuid>` pair whose request tail is all digits reads
 * as a `<bot id>:<token>` credential and is masked to `412195…9e05`. A masked
 * ID cannot be cited back, so such a receipt is shown under a stable digest
 * alias carrying none of the matched text, and every citation check resolves
 * that alias (or a masked display copied from a diagnostic surface) to its one
 * exact receipt before validating proof.
 */

import {
  createHash,
  type EffectBearingResult,
  type EffectReceipt,
  type ToolDiagnosticTextRedactor,
} from "@elizaos/core";

/** The ID a model sees and cites: exact unless redaction would alter it. */
export function receiptCitationId(
  receiptId: string,
  redactText: ToolDiagnosticTextRedactor,
): string {
  if (redactText(receiptId) === receiptId) return receiptId;
  const digest = createHash("sha256").update(receiptId).digest("hex");
  return `receipt:${digest.slice(0, 16)}`;
}

/** Render every receipt reference in a result by its citation ID. */
export function withReceiptCitationIds<T extends EffectBearingResult>(
  result: T,
  redactText: ToolDiagnosticTextRedactor,
): T {
  let changed = false;
  const cite = (id: string) => {
    const cited = receiptCitationId(id, redactText);
    if (cited !== id) changed = true;
    return cited;
  };
  const effectReceipts = result.effectReceipts?.map((receipt) => ({
    ...receipt,
    receiptId: cite(receipt.receiptId),
    ...(receipt.outcome === "rolled_back"
      ? {
          rollback: {
            ...receipt.rollback,
            receiptId: cite(receipt.rollback.receiptId),
            revertedReceiptIds: receipt.rollback.revertedReceiptIds.map(cite),
          },
        }
      : {}),
  }));
  const userFacingEffectReceiptIds =
    result.userFacingEffectReceiptIds?.map(cite);
  if (!changed) return result;
  return {
    ...result,
    ...(effectReceipts ? { effectReceipts } : {}),
    ...(userFacingEffectReceiptIds ? { userFacingEffectReceiptIds } : {}),
  };
}

/**
 * Resolve cited receipt IDs to exact IDs. An alias or masked display resolves
 * only when exactly one receipt renders that way; anything else stays as cited
 * so the caller's existing proof check rejects it.
 */
export function resolveReceiptCitations(
  cited: readonly string[],
  receipts: readonly EffectReceipt[],
  redactText: ToolDiagnosticTextRedactor,
): string[] {
  const ids = [...new Set(receipts.map((receipt) => receipt.receiptId))];
  const resolved = cited.map((id) => {
    if (ids.includes(id)) return id;
    const matches = ids.filter(
      (receiptId) =>
        receiptCitationId(receiptId, redactText) === id ||
        redactText(receiptId) === id,
    );
    return matches.length === 1 ? matches[0] : id;
  });
  return [...new Set(resolved)];
}
