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

  it.each([
    [
      "saw it. 0 stars, 0 forks, 8 commits. the demo=true flag on a 402 paywall is a nice escape hatch.",
      "Agents query contract safety without managing API keys, paying $0.02 USDC directly from their Base wallet per call. Looking for feedback!",
    ],
    [
      "saw it. 0 stars, 0 forks, 8 commits.",
      "Do you have feedback on my USDC wallet SDK?",
    ],
  ])(
    "does not read repository counts in %j as holdings when the request only mentions a wallet",
    (reply, request) => {
      expect(egress(reply, request)).toEqual({ verdict: "allow" });
    },
  );

  it.each([
    ["5 SOL.", "how much sol do i have?"],
    ["your wallet holds 5 SOL, 10 USDC", "what's in my wallet?"],
    ["- 5 SOL\n- 10 USDC", "show my token balance"],
  ])(
    "still rejects an unobserved holding stated as %j for a holdings question",
    (reply, request) => {
      expect(egress(reply, request)).toEqual({
        verdict: "reject",
        kind: "financial_holding",
      });
    },
  );

  it("still rejects an unobserved holding", () => {
    expect(egress("You hold 12 SOL.", "what's in my wallet?")).toEqual({
      verdict: "reject",
      kind: "financial_holding",
    });
  });
});
