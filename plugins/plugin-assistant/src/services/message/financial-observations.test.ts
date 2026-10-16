import { describe, expect, it } from "vitest";
import { evaluatePlannedReplyEgress } from "./egress-policy.ts";

const egress = (reply: string, request: string) =>
  evaluatePlannedReplyEgress({
    reply,
    request,
    actionResults: [],
    actions: [],
  });

describe("financial holding grounding", () => {
  it.each(["$", "₹", "₩"])(
    "does not read a %s price paid from a wallet as a held balance",
    (symbol) => {
      expect(
        egress(
          `the plugin settles ${symbol}0.01 usdc per call from the agent's own wallet.`,
          "go ahead",
        ),
      ).toEqual({ verdict: "allow" });
    },
  );

  it("still rejects an unobserved holding", () => {
    expect(egress("You hold 12 SOL.", "what's in my wallet?")).toEqual({
      verdict: "reject",
      kind: "financial_holding",
    });
  });
});
