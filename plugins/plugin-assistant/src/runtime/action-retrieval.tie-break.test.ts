/** A fused-rank tie is decided by stage evidence before the action name. */
import { expect, it } from "vitest";
import { buildActionCatalog } from "./action-catalog";
import { retrieveActions } from "./action-retrieval";

it("ranks the stronger stage evidence first when score and fused rank tie", () => {
  // Both actions match the same phone keywords. The keyword stage ranks equal
  // scores by name (ALPHA first) and BM25 ranks the shorter text first (ZULU),
  // so the two fuse to the same value.
  const catalog = buildActionCatalog([
    {
      name: "ALPHA_DELEGATE",
      contexts: ["phone"],
      description:
        "Route a phone request through the shared switchboard after the operator approves the line, the extension and the billing account.",
    },
    {
      name: "ZULU_DIAL",
      contexts: ["phone"],
      description: "Call a phone now.",
    },
  ]);
  const { results } = retrieveActions({
    catalog,
    messageText: "call my phone now",
  });
  const [first, second] = results;
  expect(first.score).toBe(second.score);
  expect(first.rrfScore).toBe(second.rrfScore);
  expect(first.stageScores.keyword).toBe(second.stageScores.keyword);
  expect(first.stageScores.bm25).toBeGreaterThan(second.stageScores.bm25 ?? 0);
  expect(first.name).toBe("ZULU_DIAL");
});
