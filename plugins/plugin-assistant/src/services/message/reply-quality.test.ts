import { describe, expect, it } from "vitest";
import { replyEndsMidClause } from "./reply-quality.ts";

// Verbatim Stage-1 reply from step-1791366273010-zw1gd6 (live 2026-10-07).
const ZW1GD6 =
  "non-custodial lending on top of the fly economy is the natural next step. you've got a token, a compute network, and now people can deploy that cash into ";

describe("replyEndsMidClause", () => {
  it.each([
    ["recorded cut-off chime-in", ZW1GD6],
    [
      "dangling article",
      "the launch looks solid and the docs are clear, honestly the part i like most is the",
    ],
    [
      "dangling conjunction",
      "the token is live on base now and the lending markets opened this morning and",
    ],
  ])("flags a reply cut off mid-sentence: %s", (_, reply) => {
    expect(replyEndsMidClause(reply)).toBe(true);
  });

  it.each([
    ["complete sentence", `${ZW1GD6.trim()} the vault.`],
    ["short casual question", "what are you into"],
    [
      "lowercase reply ending on a content word",
      "yeah the new release fixed the memory leak we kept hitting on the vps last week",
    ],
    [
      "emoji close",
      "the docs look clean and the examples actually run on the first try which is rare 🔥",
    ],
  ])("keeps a finished reply: %s", (_, reply) => {
    expect(replyEndsMidClause(reply)).toBe(false);
  });
});
