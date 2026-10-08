/**
 * Shared sanitizer for sub-agent completion relay text.
 *
 * The orchestrator captures raw tool results into structured envelope blocks
 * ("[tool output: <title>]\n<body>\n[/tool output]", emitted by
 * captureTerminalToolOutput in acp-service). Those markers are OURS, not model
 * prose, and must never reach a user-facing surface (Discord, etc.). This
 * module centralizes stripping them so every relay path — the sub-agent router
 * AND the swarm-synthesis path (issue elizaOS/eliza#11578) — shares one robust
 * implementation instead of a router-private copy the synthesis path lacked.
 */

import { tailWellFormed, truncateWellFormed } from "@elizaos/core";

/** The markers captureTerminalToolOutput puts around every block; the opening
 *  one runs on to the block's title and a closing `]`. */
const TOOL_OUTPUT_START_MARKER = "[tool output:";
const TOOL_OUTPUT_END_MARKER = "[/tool output]";

/**
 * Rewrite every captured tool-output block of `text`, keeping the prose
 * between blocks verbatim. `onBlock` gets the block's header
 * (`[tool output: <title>]`), its body and its closing marker, and returns
 * what replaces the block. An unterminated trailing block has an empty closing
 * marker and a body that runs to the end; an opener with no title end is all
 * header.
 */
function mapToolOutputBlocks(
  text: string,
  onBlock: (header: string, body: string, closer: string) => string,
): string {
  const fragments: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const blockStart = text.indexOf(TOOL_OUTPUT_START_MARKER, cursor);
    if (blockStart < 0) break;
    fragments.push(text.slice(cursor, blockStart));
    const titleEnd = text.indexOf(
      "]",
      blockStart + TOOL_OUTPUT_START_MARKER.length,
    );
    const headerEnd = titleEnd < 0 ? text.length : titleEnd + 1;
    const blockEnd = text.indexOf(TOOL_OUTPUT_END_MARKER, headerEnd);
    const bodyEnd = blockEnd < 0 ? text.length : blockEnd;
    cursor =
      blockEnd < 0 ? text.length : blockEnd + TOOL_OUTPUT_END_MARKER.length;
    fragments.push(
      onBlock(
        text.slice(blockStart, headerEnd),
        text.slice(headerEnd, bodyEnd),
        text.slice(bodyEnd, cursor),
      ),
    );
  }
  fragments.push(text.slice(cursor));
  return fragments.join("");
}

/**
 * Remove the orchestrator's OWN captured tool-output envelope blocks from relay
 * text. Robust to:
 *  - well-formed blocks with a title
 *  - empty-title blocks: `[tool output: ]` / `[tool output:]`
 *  - MULTIPLE blocks in one string
 *  - an UNTERMINATED trailing block: a dangling `[tool output:` with no closing
 *    `[/tool output]` is stripped from the marker to end.
 *
 * Preserves all surrounding prose and plain URLs (envelopes carry an explicit
 * `[/tool output]` fence or run to end-of-string; prose between blocks is
 * untouched). This matches the router's historical stripToolTranscript output
 * for the well-formed case so its existing tests stay green.
 */
export function stripToolTranscript(text: string): string {
  if (!text) return "";
  return mapToolOutputBlocks(text, () => "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Bounded excerpt of one text for a model prompt: at most `headChars` from the
 * start and `tailChars` from the end stay verbatim, and the cut between them
 * states exactly how much was omitted and where the complete text lives.
 * Text within the bound is returned unchanged.
 */
export function boundedExcerpt(
  text: string,
  bound: { headChars: number; tailChars: number; reference: string },
): string {
  if (text.length <= bound.headChars + bound.tailChars) return text;
  const head = truncateWellFormed(text, bound.headChars);
  const tail = tailWellFormed(text, bound.tailChars);
  const omitted = text.length - head.length - tail.length;
  return `${head}\n[omitted ${omitted} of ${text.length} chars here; complete text: ${bound.reference}]\n${tail}`;
}

/**
 * A transcript bounded for a model prompt. First each captured tool-output
 * body longer than `maxBodyChars` becomes a {@link boundedExcerpt} (half head,
 * half tail), with the envelope markers, titles and the prose between
 * envelopes kept verbatim; then the whole result is bounded the same way.
 * When anything was cut, a first line states the complete transcript's length
 * and where it lives, since each cut's own count is relative to what it cut.
 */
export function boundedTranscriptExcerpt(
  text: string,
  bound: {
    maxBodyChars: number;
    headChars: number;
    tailChars: number;
    reference: string;
  },
): string {
  const boundedBodies = mapToolOutputBlocks(
    text,
    (header, body, closer) =>
      header +
      boundedExcerpt(body, {
        headChars: Math.ceil(bound.maxBodyChars / 2),
        tailChars: Math.floor(bound.maxBodyChars / 2),
        reference: bound.reference,
      }) +
      closer,
  );
  const excerpt = boundedExcerpt(boundedBodies, bound);
  if (excerpt === text) return text;
  return `[excerpt of a ${text.length}-char transcript; each cut states what it omitted; complete text: ${bound.reference}]\n${excerpt}`;
}

/**
 * Strip the orchestrator's OWN completion-envelope summary lines
 * (summarizeEnvelope in completion-envelope.ts: `diff: …`, `workdir: …`,
 * `files: N`, `tests: …`, `criteria: N/M met`, …). Those lines are verifier/log
 * machine format, not model prose — when a completion summary carries them into
 * a chat relay the user sees internal paths and counters. Line-anchored on the
 * exact canonical field prefixes so builder prose is untouched.
 */
const ENVELOPE_SUMMARY_LINE =
  /^(?:diff|workdir|files|verifiedFiles|tests|criteria|unmet|risks|UNVERIFIED missing): /;

export function stripEnvelopeSummaryLines(text: string): string {
  if (!text) return "";
  return text
    .split("\n")
    .filter((line) => !ENVELOPE_SUMMARY_LINE.test(line.trim()))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Strip the canonical structured-proof completion lines our create prompts
 * demand from builders (`APP_CREATE_DONE {...}` / `PLUGIN_CREATE_DONE {...}`).
 * They are machine proof for the validator, not chat. When a stripped line
 * carries a `liveUrl` the user-facing text keeps that one load-bearing fact as
 * plain prose (unless the surrounding text already states the URL).
 */
const STRUCTURED_PROOF_LINE = /(?:APP|PLUGIN)_CREATE_DONE\s*\{/;

export function stripStructuredProofLines(text: string): string {
  if (!text) return "";
  const kept: string[] = [];
  const liveUrls: string[] = [];
  for (const line of text.split("\n")) {
    if (!STRUCTURED_PROOF_LINE.test(line.trim())) {
      kept.push(line);
      continue;
    }
    const url = line.match(/"liveUrl"\s*:\s*"([^"]+)"/)?.[1];
    if (url) liveUrls.push(url);
  }
  let out = kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  for (const url of liveUrls) {
    if (!out.includes(url)) {
      out = out ? `${out}\nLive at ${url}` : `Live at ${url}`;
    }
  }
  return out;
}

/**
 * Full relay-sanitization pipeline: strip envelope blocks, envelope summary
 * lines, and structured-proof lines. Returns ""
 * when nothing survives (callers substitute their own default, e.g.
 * "Task completed.").
 */
export function sanitizeCompletionRelay(
  text: string | undefined | null,
  _maxChars?: number,
): string {
  if (!text) return "";
  const stripped = stripStructuredProofLines(
    stripEnvelopeSummaryLines(stripToolTranscript(text)),
  );
  return stripped;
}

export { TOOL_OUTPUT_END_MARKER };
