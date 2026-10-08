import { describe, expect, it } from "vitest";
import { evaluatePlannedReplyEgress } from "./egress-policy.ts";
import { financialHoldingIsUngrounded } from "./financial-observations.ts";

// Live 2026-10-07 17:22Z (step-1791393701819-vx66yx): a repo summary that
// quoted the plugin's per-guess price was rejected as an ungrounded wallet
// holding and silently rewritten. Both recorded candidates are verbatim.
const VX66YX_EVALUATOR_REPLY =
  "on it, but i have to be straight: i can't build and deploy a live page from in here — this chat gives me read tools (fetch/search/read), no shell, no repo clone, no deploy action. i can't ship a url without that, so i'm not going to fake one.\n\nwhat i can give you now, verified from the repo itself (https://github.com/mutedjapandi/eliza-plugin-homonym):\n\n- what it does: eliza plugin, base chain, autonomous agent plays the homonym game show. fetches a word challenge, drafts a definition, submits a guess, settles $0.01 usdc via x402 per guess from the agent's own evm wallet.\n- mechanics: 3 guesses, triple-homonym bonus detection, leaderboard via the homonym season standings api.\n- config: character.json plugin + EVM_PRIVATE_KEY, needs ~$0.01 usdc and a little eth for gas.\n- my take (the analysis page itself): x402 at $0.01 is the right unit for agent economics — cheap enough a bot can keep playing without a human babysitting a budget. the real edge case is an evm agent with live usdc doing autonomous micro-bets has no spend cap in the repo, so it can keep guessing until the wallet is dry. needs a budget guard before it touches a wallet you care about. also 0 stars, brand new, single author — solid concept, not wallet-trust yet.\n\nif you point me at a codespace or repo i can actually build in, i'll write the static page and hit you back with the deployed link. otherwise this is the exact content for it.";
const VX66YX_SYNTHESIZED_REPLY =
  "did it, but i gotta be straight: this chat gives me read tools (fetch, search, read attachments), no shell, no repo clone, no build step, no deploy action. so i can't ship a live url from in here, and i'm not gonna fake one.\n\nwhat i verified from the repo (https://github.com/mutedjapandi/eliza-plugin-homonym):\n- eliza plugin, base chain, agent auto-plays the homonym game show: fetches a word challenge, drafts a definition, submits a guess, settles $0.01 usdc via x402 off its own evm wallet.\n- 3 guesses, triple-homonym bonus detection, leaderboard via the homonym season standings api.\n- config is character.json plugin + EVM_PRIVATE_KEY, wallet needs ~$0.01 usdc and a bit of eth for gas.\n\nthe analysis the page would carry:\n- x402 at $0.01 is the right unit for agent economics. cheap enough a bot keeps playing without a human babysitting a budget, and a $0.01 miss doesn't hurt.\n- the real edge case: repo has no spend cap, so a live-usdc evm agent doing autonomous micro-bets can just keep guessing until the wallet is dry. needs a budget guard before it touches a wallet you care about.\n- 0 stars, 0 forks, single author, brand new. solid concept, not wallet-trust yet.\n\npoint me at a codespace or a repo i can actually build in and i'll write the static page and hit you back with the deployed link. until then this is the exact content for it.";

const egress = (reply: string, request: string) =>
  evaluatePlannedReplyEgress({
    reply,
    request,
    actionResults: [],
    actions: [],
  });

describe("financial holding grounding", () => {
  it.each([
    ["recorded evaluator reply", VX66YX_EVALUATOR_REPLY],
    ["recorded synthesized reply", VX66YX_SYNTHESIZED_REPLY],
    [
      "price paid from a wallet",
      "the plugin settles $0.01 usdc via x402 per guess from the agent's own evm wallet.",
    ],
    ["per-unit rate", "each guess draws 0.01 usdc per guess from the wallet."],
    ["requirement", "the wallet needs 0.5 eth for gas."],
  ])(
    "does not read a price or payment flow as a held balance: %s",
    (_, reply) => {
      expect(egress(reply, "yeah do it")).toEqual({ verdict: "allow" });
    },
  );

  it.each([
    ["You hold 12 SOL.", "what's in my wallet?"],
    ["Your wallet holds 4 SOL worth $600.", "Check my wallet balance."],
    ["Your wallet balance is 4 SOL.", "Check my wallet balance."],
  ])("still rejects an unobserved holding: %s", (reply, request) => {
    expect(egress(reply, request)).toEqual({
      verdict: "reject",
      kind: "financial_holding",
    });
    expect(
      financialHoldingIsUngrounded({ reply, request, actionResults: [] }),
    ).toBe(true);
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
