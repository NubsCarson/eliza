/**
 * Lossless model-facing receipt citations. Receipt IDs are runtime-issued, but
 * the shared credential-shape pass can still match inside one: a
 * `<request uuid>:<resource uuid>` pair whose request tail is all digits reads
 * as a `<bot id>:<token>` credential and is masked to `abcdef…1234`. A masked
 * ID cannot be cited back, so such a receipt is shown under a stable digest
 * alias carrying none of the matched text, and every citation check resolves
 * that alias to its one exact receipt before validating proof.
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
  const cite = (id: string) => receiptCitationId(id, redactText);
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
  return {
    ...result,
    ...(effectReceipts ? { effectReceipts } : {}),
    ...(userFacingEffectReceiptIds ? { userFacingEffectReceiptIds } : {}),
  };
}

/**
 * Resolve cited receipt IDs to exact IDs. An alias resolves to the one receipt
 * it renders; anything else stays as cited so the caller's existing proof
 * check rejects it.
 */
export function resolveReceiptCitations(
  cited: readonly string[],
  receipts: readonly EffectReceipt[],
  redactText: ToolDiagnosticTextRedactor,
): string[] {
  const exact = new Map(
    receipts.map((receipt) => [
      receiptCitationId(receipt.receiptId, redactText),
      receipt.receiptId,
    ]),
  );
  return [...new Set(cited.map((id) => exact.get(id) ?? id))];
}
