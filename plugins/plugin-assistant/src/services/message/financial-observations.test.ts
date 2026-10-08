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
  it.each([
    [
      "price paid from a wallet",
      "the plugin settles $0.01 usdc via x402 per guess from the agent's own evm wallet.",
    ],
    ["per-unit rate", "each guess draws 0.01 usdc per guess from the wallet."],
    ["requirement", "the wallet needs 0.5 eth for gas."],
  ])(
    "does not read a price or payment flow as a held balance: %s",
    (_, reply) => {
      expect(egress(reply, "go ahead")).toEqual({ verdict: "allow" });
    },
  );

  it("still rejects an unobserved holding", () => {
    expect(egress("You hold 12 SOL.", "what's in my wallet?")).toEqual({
      verdict: "reject",
      kind: "financial_holding",
    });
  });

  it("reads a balance stated after an earlier payment word as a holding", () => {
    expect(
      egress(
        "After the transfer your wallet holds 12 SOL.",
        "what's in my wallet?",
      ),
    ).toEqual({ verdict: "reject", kind: "financial_holding" });
  });
});
