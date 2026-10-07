/**
 * Unit tests for the shared relay sanitizer (issue elizaOS/eliza#11578).
 *
 * The swarm-synthesis relay path posted sub-agent finalText VERBATIM to the
 * connector, leaking the orchestrator's own `[tool output: …]` envelope blocks
 * to the user. This module centralizes stripping them; these tests pin the
 * robustness cases (empty titles, unterminated blocks, multiple blocks, long
 * remnants) that the router-private copy did not cover.
 */

import { describe, expect, it } from "vitest";

import {
  boundedExcerpt,
  boundedTranscriptExcerpt,
  excerptToolTranscript,
  sanitizeCompletionRelay,
  stripToolTranscript,
} from "../../src/services/transcript-sanitizer.ts";

describe("stripToolTranscript", () => {
  it("strips a normal well-formed envelope block, keeping prose", () => {
    const input =
      "Done building the app.\n" +
      "[tool output: bash]\n$ ls\nfile.txt\n[/tool output]\n" +
      "All set.";
    const out = stripToolTranscript(input);
    expect(out).toContain("Done building the app.");
    expect(out).toContain("All set.");
    expect(out).not.toContain("[tool output:");
    expect(out).not.toContain("[/tool output]");
    expect(out).not.toContain("file.txt");
  });

  it("strips an empty-title envelope block", () => {
    const input =
      'prefix\n[tool output: ""]\nsecret body\n[/tool output]\nsuffix';
    const out = stripToolTranscript(input);
    expect(out).toContain("prefix");
    expect(out).toContain("suffix");
    expect(out).not.toContain("secret body");
    expect(out).not.toContain("tool output");
  });

  it("strips a bare-colon empty-title envelope block", () => {
    const input = "a\n[tool output:]\nbody\n[/tool output]\nb";
    const out = stripToolTranscript(input);
    expect(out).toBe("a\n\nb");
  });

  it("strips MULTIPLE envelope blocks", () => {
    const input =
      "start\n" +
      "[tool output: one]\naaa\n[/tool output]\n" +
      "middle\n" +
      "[tool output: two]\nbbb\n[/tool output]\n" +
      "end";
    const out = stripToolTranscript(input);
    expect(out).toContain("start");
    expect(out).toContain("middle");
    expect(out).toContain("end");
    expect(out).not.toContain("aaa");
    expect(out).not.toContain("bbb");
    expect(out).not.toContain("[tool output:");
  });

  it("strips an UNTERMINATED trailing block to end of string", () => {
    const input =
      "here is the result\n[tool output: truncated]\nhalf a body that never closes";
    const out = stripToolTranscript(input);
    expect(out).toBe("here is the result");
    expect(out).not.toContain("[tool output:");
    expect(out).not.toContain("half a body");
  });

  it("preserves prose and plain URLs", () => {
    const input =
      "PR opened: https://github.com/elizaos/eliza/pull/123 — see the diff.";
    const out = stripToolTranscript(input);
    expect(out).toBe(input.trim());
    expect(out).toContain("https://github.com/elizaos/eliza/pull/123");
  });

  it("returns empty string for empty input", () => {
    expect(stripToolTranscript("")).toBe("");
  });
});

describe("sanitizeCompletionRelay", () => {
  it("strips envelopes while preserving the complete oversized remnant", () => {
    const remnant = "z".repeat(10_000);
    const input = `${remnant}\n[tool output: t]\nbody\n[/tool output]`;
    const out = sanitizeCompletionRelay(input);
    expect(out).toBe(remnant);
    expect(out).not.toContain("[tool output:");
  });

  it("does NOT reduce a long pure-prose deliverable to a bare marker (#11605 regression)", () => {
    // The confirmed failure: a 2.4KB detailed-migration-plan answer (strip is
    // a no-op — no envelopes) synthesized as literally the elision marker.
    const prose = "Here is the detailed migration plan you asked for. ".repeat(
      48,
    ); // ~2.4KB
    const out = sanitizeCompletionRelay(prose);
    expect(out).not.toBe(`[output elided — ${prose.length} chars]`);
    expect(
      out.startsWith("Here is the detailed migration plan you asked for."),
    ).toBe(true);
  });

  it("returns empty when the whole payload was tool output", () => {
    const input = "[tool output: t]\nonly a tool dump\n[/tool output]";
    expect(sanitizeCompletionRelay(input)).toBe("");
  });

  it("returns empty for nullish input", () => {
    expect(sanitizeCompletionRelay(undefined)).toBe("");
    expect(sanitizeCompletionRelay(null)).toBe("");
  });
});

describe("stripEnvelopeSummaryLines", () => {
  it("strips summarizeEnvelope machine lines from a chat relay (live incident shape)", () => {
    const relayed = [
      "starfall is live.",
      "",
      "link: https://nubilio.org/apps/starfall/",
      "workdir: /home/milady/.eliza/workspaces/task-241a6410",
      "diff: 12 files changed",
      "files: 12",
      "tests: bun run test → exit 0",
      "criteria: 3/3 met",
    ].join("\n");
    const out = sanitizeCompletionRelay(relayed);
    expect(out).toContain("starfall is live.");
    expect(out).toContain("link: https://nubilio.org/apps/starfall/");
    expect(out).not.toContain("workdir:");
    expect(out).not.toContain("diff:");
    expect(out).not.toContain("criteria:");
  });

  it("leaves builder prose mentioning tests untouched", () => {
    const prose = "All tests pass now; the tests: they were flaky before.";
    expect(sanitizeCompletionRelay(prose)).toBe(prose);
  });
});

describe("stripStructuredProofLines", () => {
  it("strips APP_CREATE_DONE proof lines and surfaces liveUrl as prose", () => {
    const relayed = [
      "App verification passed.",
      "",
      'APP_CREATE_DONE {"appName":"ocean-wave-loop","files":["src/index.tsx"],"tests":{"passed":2,"failed":0},"liveUrl":"https://nubilio.org/apps/ocean-wave-loop/"}',
    ].join("\n");
    const out = sanitizeCompletionRelay(relayed);
    expect(out).not.toContain("APP_CREATE_DONE");
    expect(out).toContain("Live at https://nubilio.org/apps/ocean-wave-loop/");
  });

  it("does not duplicate a URL already stated in prose", () => {
    const relayed = [
      "The app is live at https://nubilio.org/apps/foo/",
      'APP_CREATE_DONE {"appName":"foo","liveUrl":"https://nubilio.org/apps/foo/"}',
    ].join("\n");
    const out = sanitizeCompletionRelay(relayed);
    expect(out.match(/nubilio\.org\/apps\/foo/g)).toHaveLength(1);
    expect(out).not.toContain("APP_CREATE_DONE");
  });
});

describe("boundedExcerpt", () => {
  const bound = { headChars: 4, tailChars: 6, reference: "the record" };

  it("returns text within the bound unchanged", () => {
    expect(boundedExcerpt("0123456789", bound)).toBe("0123456789");
  });

  it("keeps head and tail verbatim and states the exact omitted span", () => {
    expect(boundedExcerpt("abcdefghijklmnopqrstuvwxyz", bound)).toBe(
      "abcd\n[omitted 16 of 26 chars here; complete text: the record]\nuvwxyz",
    );
  });

  it("never splits a surrogate pair at either cut", () => {
    const out = boundedExcerpt(`abc🧭${"x".repeat(50)}🧭yyyy`, bound);
    expect(out.isWellFormed()).toBe(true);
    expect(out).toContain("[omitted 52 of 61 chars here");
  });
});

describe("excerptToolTranscript", () => {
  const bound = { maxBodyChars: 10, reference: "the task_complete event" };

  it("bounds an oversized tool body and keeps prose, title and markers", () => {
    const body = `HEAD-${"A".repeat(500_000)}-TAIL`;
    const input = `Rendering the gallery.\n[tool output: Read gallery.png]\n${body}\n[/tool output]\nThe app is live.`;
    const out = excerptToolTranscript(input, bound);
    expect(out).toBe(
      "Rendering the gallery.\n[tool output: Read gallery.png]\nHEAD\n" +
        "[omitted 500002 of 500012 chars here; complete text: the task_complete event]\n" +
        "TAIL\n[/tool output]\nThe app is live.",
    );
  });

  it("leaves bodies within the bound and envelope-free text unchanged", () => {
    const input = "[tool output: curl]\n200\n[/tool output]\nshort report";
    expect(excerptToolTranscript(input, bound)).toBe(input);
    expect(excerptToolTranscript("plain prose", bound)).toBe("plain prose");
  });

  it("bounds an unterminated trailing block to end of string", () => {
    const out = excerptToolTranscript(
      `done\n[tool output: log]\n${"z".repeat(100)}`,
      bound,
    );
    expect(out).toBe(
      "done\n[tool output: log]\nzzzz\n[omitted 91 of 101 chars here; complete text: the task_complete event]\nzzzzz",
    );
  });
});

describe("boundedTranscriptExcerpt", () => {
  const bound = {
    maxBodyChars: 10,
    headChars: 20,
    tailChars: 30,
    reference: "session s1 output",
  };

  it("returns a transcript within every bound unchanged, with no header", () => {
    const input = "[tool output: ls]\na.txt\n[/tool output]\nok";
    expect(boundedTranscriptExcerpt(input, bound)).toBe(input);
  });

  it("states the complete transcript length once, then each cut", () => {
    const input = `${"n".repeat(100)}\n[tool output: cat]\n${"b".repeat(1_000)}\n[/tool output]\nlast line`;
    const out = boundedTranscriptExcerpt(input, bound);
    expect(
      out.startsWith(
        `[excerpt of a ${input.length}-char transcript; each cut states what it omitted; complete text: session s1 output]\n${"n".repeat(20)}\n[omitted `,
      ),
    ).toBe(true);
    expect(out.endsWith("\n[/tool output]\nlast line")).toBe(true);
    expect(out.length).toBeLessThan(400);
  });
});
