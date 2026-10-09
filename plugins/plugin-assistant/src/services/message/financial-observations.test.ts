import { describe, expect, it } from "vitest";
import { evaluatePlannedReplyEgress } from "./egress-policy.ts";

describe("financial holding grounding", () => {
  it("does not read a currency-symbol price paid from a wallet as a held balance", () => {
    expect(
      evaluatePlannedReplyEgress({
        reply:
          "the plugin settles $0.01 usdc via x402 per guess from the agent's own evm wallet.",
        request: "go ahead",
        actionResults: [],
        actions: [],
      }),
    ).toEqual({ verdict: "allow" });
  });
});
