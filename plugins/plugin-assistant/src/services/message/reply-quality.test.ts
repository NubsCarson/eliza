import { describe, expect, it } from "vitest";
import { CUT_OFF_REPLY } from "../../__tests__/stage1/fixtures.js";
import { replyEndsMidClause } from "./reply-quality.ts";

describe("replyEndsMidClause", () => {
  it.each([
    ["dangling preposition", CUT_OFF_REPLY],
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
    ["complete sentence", `${CUT_OFF_REPLY.trim()} the vault.`],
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
