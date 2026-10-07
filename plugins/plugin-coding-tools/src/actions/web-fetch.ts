/**
 * WEB_FETCH gives the headless coding agent a direct, hardened URL reader.
 * The action is intentionally plugin-local so coding-only examples do not need
 * the full agent runtime action bundle, while the network guard remains shared
 * through core.
 *
 * A body longer than one page is returned as a progressive read: a bounded
 * page, a header that names the omitted range and the exact continuation call,
 * and a `tool-result` ReadView. Continuations are served byte-exact from a
 * short-lived in-process copy keyed by the body's SHA-256 revision, or from a
 * fresh fetch whose body must hash to that same revision. Tool results are
 * pasted into every later planner and evaluator call of the turn, so an
 * unbounded body (a 251K-character GitHub release JSON) turned one evaluator
 * call into ~93K prompt tokens.
 */
import { createHash } from "node:crypto";
import type {
  Action,
  ActionResult,
  HandlerCallback,
  IAgentRuntime,
  Memory,
  State,
} from "@elizaos/core";
import {
  buildReadView,
  logger,
  stripHtmlRawTextElements,
  toWellFormedUnicode,
} from "@elizaos/core";
import { decodeHTML } from "entities";
import {
  failureToActionResult,
  readParam,
  readStringParam,
  successActionResult,
} from "../lib/format.js";
import { guardedTextHttpRequest } from "../lib/web-http.js";
import { CODING_TOOLS_CONTEXTS } from "../types.js";

/**
 * Capability kill switch, mirroring the agent-runtime WEB_FETCH action:
 * `ELIZA_WEB_FETCH=0|false|off` disables outbound fetches. Checked at
 * `validate` AND at handler entry so a disabled capability never runs even
 * when the action was registered or invoked through another path.
 */
export function isCodingWebFetchEnabled(): boolean {
  const raw = process.env.ELIZA_WEB_FETCH?.trim().toLowerCase();
  return !(raw === "0" || raw === "false" || raw === "off");
}

function decodeHtmlEntity(entity: string): string {
  if (entity.startsWith("#")) {
    const code = entity.startsWith("#x")
      ? Number.parseInt(entity.slice(2), 16)
      : Number.parseInt(entity.slice(1), 10);
    // Exclude the UTF-16 surrogate range as well as values outside Unicode.
    // Once this scalar-value guard passes, String.fromCodePoint cannot throw.
    const isUnicodeScalarValue =
      Number.isInteger(code) &&
      code >= 0 &&
      code <= 0x10ffff &&
      (code < 0xd800 || code > 0xdfff);
    // The numeric spellings of U+00A0 (&#160; / &#xA0;) decode to the same
    // character as &nbsp;, so they must become the same readable plain space.
    return isUnicodeScalarValue
      ? String.fromCodePoint(code).replace(/\u00a0/g, " ")
      : `&${entity};`;
  }
  return decodeHTML(`&${entity};`).replace(/\u00a0/g, " ");
}

function normalizeWhitespace(text: string): string {
  return text
    .replace(/\r/g, "")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ +([.,;:!?])/g, "$1")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function htmlToReadableText(html: string): string {
  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  const withoutNoise = stripHtmlRawTextElements(html)
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ");
  const text = withoutNoise
    .replace(
      /<\/?(?:h[1-6]|p|div|section|article|main|header|footer|li|ul|ol|tr|br)\b[^>]*>/gi,
      "\n",
    )
    .replace(/<[^>]+>/g, " ")
    .replace(
      /&([a-zA-Z][a-zA-Z0-9]+|#[0-9]+|#x[0-9a-fA-F]+);/g,
      (_m, entity: string) => decodeHtmlEntity(entity),
    );
  const body = normalizeWhitespace(text);
  const normalizedTitle = title
    ? normalizeWhitespace(
        title.replace(
          /&([a-zA-Z][a-zA-Z0-9]+|#[0-9]+|#x[0-9a-fA-F]+);/g,
          (_m, entity: string) => decodeHtmlEntity(entity),
        ),
      )
    : "";
  if (normalizedTitle && !body.startsWith(normalizedTitle)) {
    return normalizeWhitespace(`${normalizedTitle}\n\n${body}`);
  }
  return body;
}

const MAX_JSON_EXTRACT_DEPTH = 16;
const MAX_JSON_EXTRACT_PATH_LENGTH = 1024;
const MAX_JSON_EXTRACT_SEGMENT_LENGTH = 256;

/**
 * Model-written paths often use JSONPath spellings for array items
 * (`current_condition[0]`, `$.items[2].name`). Address them as the equivalent
 * dotted path, but only after the literal path missed so a key that really
 * contains brackets keeps its exact meaning.
 */
function resolveExtractPath(root: unknown, path: string): unknown {
  const literal = resolveJsonPath(root, path);
  if (literal !== undefined) return literal;
  const dotted = path
    .replace(/^\$(?=\.|\[|$)/, "")
    .replace(/\[(\d+)\]/g, ".$1")
    .replace(/^\./, "");
  return dotted !== path ? resolveJsonPath(root, dotted) : undefined;
}

function resolveJsonPath(root: unknown, path: string): unknown {
  if (path.length === 0 || path.length > MAX_JSON_EXTRACT_PATH_LENGTH)
    return undefined;
  const segments = path.split(".");
  if (segments.length === 0 || segments.length > MAX_JSON_EXTRACT_DEPTH)
    return undefined;
  let current = root;
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment.length > MAX_JSON_EXTRACT_SEGMENT_LENGTH
    )
      return undefined;
    if (current === null || typeof current !== "object") return undefined;
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(current as object, segment);
    } catch {
      return undefined;
    }
    if (!descriptor || !("value" in descriptor)) return undefined;
    current = descriptor.value;
  }
  return current;
}

type WebFetchKind = "html" | "json" | "text";

function extractBody(
  body: string,
  contentType: string,
  extract: string | undefined,
): { value: string; kind: WebFetchKind; extractResolved?: boolean } {
  const type = contentType.toLowerCase();
  const trimmed = body.trim();
  const unresolved = extract ? { extractResolved: false } : {};
  if (type.includes("html")) {
    return { value: htmlToReadableText(body), kind: "html", ...unresolved };
  }
  if (
    type.includes("json") ||
    (!type && (trimmed.startsWith("{") || trimmed.startsWith("[")))
  ) {
    try {
      const parsed = JSON.parse(body) as unknown;
      const selected = extract ? resolveExtractPath(parsed, extract) : parsed;
      // A fuzzy or unresolved extract path must not hard-fail the fetch: fall back
      // to the full JSON so the model can still read it and pick out what it needs,
      // rather than surfacing an io_error for a best-effort path hint. The
      // result reports the miss so the model never mistakes the whole
      // document for the field it asked for.
      const jsonValue = extract && selected === undefined ? parsed : selected;
      return {
        value: JSON.stringify(jsonValue),
        kind: "json",
        ...(extract ? { extractResolved: selected !== undefined } : {}),
      };
    } catch {
      // error-policy:J4 Malformed JSON falls back to raw text extraction rather than failing
      return { value: body.trim(), kind: "text", ...unresolved };
    }
  }
  return { value: body.trim(), kind: "text", ...unresolved };
}

/** Characters of extracted body one WEB_FETCH result carries into the model. */
export const DEFAULT_WEB_FETCH_PAGE_CHARS = 16_000;
const MIN_WEB_FETCH_PAGE_CHARS = 1_000;
const MAX_WEB_FETCH_PAGE_CHARS = 1_000_000;
const CONTINUATION_TTL_MS = 15 * 60_000;
const CONTINUATION_MAX_ENTRIES = 8;
const JSON_OUTLINE_MAX_PATHS = 48;
const JSON_OUTLINE_MAX_DEPTH = 3;
const REVISION_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Page size for the model-facing body. `ELIZA_WEB_FETCH_PAGE_CHARS` lets an
 * operator match a provider's tokens-per-minute budget; an invalid value is
 * reported and the default stays in force.
 */
function resolveWebFetchPageChars(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const raw = env.ELIZA_WEB_FETCH_PAGE_CHARS?.trim();
  if (!raw) return DEFAULT_WEB_FETCH_PAGE_CHARS;
  const value = /^[1-9]\d*$/.test(raw) ? Number(raw) : Number.NaN;
  if (
    !Number.isSafeInteger(value) ||
    value < MIN_WEB_FETCH_PAGE_CHARS ||
    value > MAX_WEB_FETCH_PAGE_CHARS
  ) {
    logger.warn(
      `[WEB_FETCH] ELIZA_WEB_FETCH_PAGE_CHARS must be an integer between ${MIN_WEB_FETCH_PAGE_CHARS} and ${MAX_WEB_FETCH_PAGE_CHARS}; using ${DEFAULT_WEB_FETCH_PAGE_CHARS}`,
    );
    return DEFAULT_WEB_FETCH_PAGE_CHARS;
  }
  return value;
}

interface FetchedBody {
  /** The URL and extract the model asked for; continuations must repeat them. */
  url: string;
  extract: string | undefined;
  text: string;
  revision: string;
  kind: WebFetchKind;
  extractResolved?: boolean;
  metadata: {
    final_url: string;
    status: number;
    content_type: string;
    retrieved_at: string;
  };
}

/**
 * Bodies that were paged, so their continuation reads exactly what the first
 * page came from even when the endpoint is live (prices, weather). Insertion
 * order is recency; a fresh fetch whose hash matches restores evicted ones.
 */
const continuationBodies = new Map<
  string,
  { body: FetchedBody; expiresAt: number }
>();

function continuationKey(
  revision: string,
  url: string,
  extract: string | undefined,
): string {
  return `${revision}\u0000${url}\u0000${extract ?? ""}`;
}

function rememberBody(body: FetchedBody): void {
  const key = continuationKey(body.revision, body.url, body.extract);
  continuationBodies.delete(key);
  continuationBodies.set(key, {
    body,
    expiresAt: Date.now() + CONTINUATION_TTL_MS,
  });
  while (continuationBodies.size > CONTINUATION_MAX_ENTRIES) {
    const oldest = continuationBodies.keys().next().value;
    if (oldest === undefined) break;
    continuationBodies.delete(oldest);
  }
}

function recallBody(
  revision: string,
  url: string,
  extract: string | undefined,
): FetchedBody | undefined {
  const now = Date.now();
  for (const [key, entry] of continuationBodies) {
    if (entry.expiresAt <= now) continuationBodies.delete(key);
  }
  const key = continuationKey(revision, url, extract);
  const entry = continuationBodies.get(key);
  if (!entry) return undefined;
  continuationBodies.delete(key);
  continuationBodies.set(key, {
    body: entry.body,
    expiresAt: now + CONTINUATION_TTL_MS,
  });
  return entry.body;
}

export function __resetWebFetchContinuationsForTests(): void {
  continuationBodies.clear();
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** End of the page starting at `start`: a line boundary in its final quarter
 * when one exists, never between the halves of a surrogate pair. */
function pageEnd(text: string, start: number, pageChars: number): number {
  const limit = start + pageChars;
  if (limit >= text.length) return text.length;
  let end = limit;
  const newline = text.lastIndexOf("\n", end - 1);
  if (newline >= start + Math.floor(pageChars * 0.75)) end = newline + 1;
  if (
    end > start + 1 &&
    isHighSurrogate(text.charCodeAt(end - 1)) &&
    isLowSurrogate(text.charCodeAt(end))
  ) {
    end -= 1;
  }
  return end;
}

function describeJsonValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return `array(${value.length})`;
  if (typeof value === "string") return `string(${value.length} chars)`;
  if (typeof value === "object") {
    return `object(${Object.keys(value as object).length} keys)`;
  }
  return typeof value;
}

/**
 * Breadth-first map of extract-ready dotted paths, so a model holding only the
 * first page can address a field that lies beyond it. Arrays are described by
 * their length and first item.
 */
function jsonOutline(root: unknown): string {
  const lines = [`(root): ${describeJsonValue(root)}`];
  const queue: { path: string; value: unknown; depth: number }[] = [
    { path: "", value: root, depth: 0 },
  ];
  let unlisted = 0;
  for (let index = 0; index < queue.length; index++) {
    const { path, value, depth } = queue[index] as (typeof queue)[number];
    if (depth >= JSON_OUTLINE_MAX_DEPTH || !value || typeof value !== "object")
      continue;
    const children: [string, unknown][] = Array.isArray(value)
      ? value.length > 0
        ? [["0", value[0]]]
        : []
      : Object.entries(value as Record<string, unknown>);
    for (const [key, child] of children) {
      if (lines.length > JSON_OUTLINE_MAX_PATHS) {
        unlisted++;
        continue;
      }
      const segment = /^[\w$-]+$/.test(key) ? key : JSON.stringify(key);
      const childPath = path ? `${path}.${segment}` : segment;
      lines.push(`${childPath}: ${describeJsonValue(child)}`);
      queue.push({ path: childPath, value: child, depth: depth + 1 });
    }
  }
  if (unlisted > 0) lines.push(`(${unlisted} more paths not listed)`);
  return lines.join("\n");
}

function bodyResultData(body: FetchedBody): Record<string, unknown> {
  return {
    action: "WEB_FETCH",
    url: body.url,
    ...body.metadata,
    retrieved_at_basis:
      "HTTP retrieval completed; not the source publication or market update time",
    kind: body.kind,
    truncated: false,
    ...(body.extract !== undefined && body.extractResolved !== undefined
      ? {
          extract_resolved: body.extractResolved,
          ...(body.extractResolved
            ? {}
            : {
                extract_note: `extract "${body.extract}" did not resolve${body.kind === "json" ? "" : ` (the response is ${body.kind}, not JSON)`}; the whole response body is returned instead of that field`,
              }),
        }
      : {}),
  };
}

/**
 * One page of a body longer than a page. The header names the shown and
 * omitted ranges and the exact call that reads on; nothing is dropped
 * without the model being told where it is.
 */
function pagedBodyResult(
  body: FetchedBody,
  offset: number,
  pageChars: number,
): ActionResult {
  const total = body.text.length;
  if (offset >= total) {
    return failureToActionResult(
      {
        reason: "invalid_param",
        message: `offset ${offset} is at or beyond the end of this body (${total} characters)`,
      },
      { action: "WEB_FETCH", url: body.url, total_characters: total },
    );
  }
  const start =
    offset > 0 &&
    isLowSurrogate(body.text.charCodeAt(offset)) &&
    isHighSurrogate(body.text.charCodeAt(offset - 1))
      ? offset - 1
      : offset;
  const end = pageEnd(body.text, start, pageChars);
  const hasMore = end < total;
  const page = body.text.slice(start, end);
  const shown = `characters ${start}-${end} of ${total} (${body.kind})`;
  const nextCall = JSON.stringify({
    url: body.url,
    ...(body.extract !== undefined ? { extract: body.extract } : {}),
    offset: end,
    expectedRevision: body.revision,
  });
  const earlier =
    start > 0
      ? ` Characters 0-${start} are on the earlier pages of this revision.`
      : "";
  const header = hasMore
    ? `[WEB_FETCH partial body: ${shown}.${earlier} The remaining ${total - end} characters are not shown here; they are kept exactly for continuation. Read the next page with WEB_FETCH ${nextCall}.${body.kind === "json" ? ' To read one JSON field whole instead, pass extract with a dotted path (array indexes as numbers, e.g. "0.name").' : ""}]`
    : start > 0
      ? `[WEB_FETCH partial body: ${shown}; final page.${earlier}]`
      : `[WEB_FETCH body: ${shown}; complete.]`;
  let outline = "";
  if (hasMore && start === 0 && body.kind === "json") {
    try {
      outline = `JSON outline (extract path: type):\n${jsonOutline(JSON.parse(body.text))}\n`;
    } catch {
      // error-policy:J3 the outline is an addressing aid; the page and
      // continuation remain complete without it.
      outline = "";
    }
  }
  const readView = buildReadView({
    reference: {
      kind: "tool-result",
      ref: `web_fetch:${body.revision}`,
      revision: body.revision,
      resumability: "session-safe",
    },
    slice: {
      range: { unit: "fragment", start, end, total },
      hasPrevious: start > 0,
      hasMore,
      ...(hasMore ? { nextOffset: end } : {}),
      revision: body.revision,
      completeness: hasMore ? "partial-recoverable" : "complete",
      sliceSha256: sha256Hex(page),
      sourceSha256: body.revision,
    },
  });
  logger.debug(
    `[WEB_FETCH] paged ${body.url} ${start}-${end}/${total} revision=${body.revision.slice(0, 12)}`,
  );
  return successActionResult(`${header}\n${outline}\n${page}`, {
    ...bodyResultData(body),
    readView,
  });
}

export const webFetchAction: Action = {
  name: "WEB_FETCH",
  // "web" belongs alongside the coding contexts: stage-1's routing vocabulary
  // names `web` for live-lookup turns, and an action literally named
  // WEB_SEARCH/WEB_FETCH being unreachable from the `web` context left
  // candidate-less web turns with no web tool on the planner surface
  // (observed live: a weather+note composite surfaced only the CONTACT
  // family).
  contexts: [...CODING_TOOLS_CONTEXTS, "web"],
  contextGate: { anyOf: [...CODING_TOOLS_CONTEXTS, "web"] },
  roleGate: { minRole: "ADMIN" },
  similes: ["LOOKUP_WEB", "WEB_LOOKUP", "FETCH_URL", "HTTP_GET", "GET_URL"],
  routingHint:
    "fetch ONE specific URL, JSON API, or data file whose address you have or can construct exactly -> WEB_FETCH; this is the exact-and-fresh path for live NOW-values: spot crypto price -> https://api.coingecko.com/api/v3/simple/price?ids=<coin>&vs_currencies=usd, current weather -> https://wttr.in/<city>?format=j1; to discover pages with no constructable URL -> WEB_SEARCH",
  description:
    "Fetch one specific public HTTPS URL and return readable text. Supports HTML extraction, JSON, and plain text. Prefer this over WEB_SEARCH for live NOW-values (spot prices, exchange rates, current weather) by constructing the live API URL yourself. A long body returns one page plus the exact call (offset, expectedRevision) that reads the next page. Blocks private/internal hosts, redirects to private/internal hosts, non-HTTPS URLs, binary content, oversized reads, and timeouts.",
  parameters: [
    {
      name: "url",
      description: "Absolute public https URL to fetch.",
      required: true,
      schema: { type: "string" },
    },
    {
      name: "extract",
      description:
        "Optional dotted JSON path when the response is JSON (array indexes as numbers, e.g. 0.name).",
      required: false,
      schema: { type: "string" },
    },
    {
      name: "offset",
      description:
        "For continuation only: the character offset named by the previous WEB_FETCH page. Omit on a first fetch.",
      required: false,
      schema: { type: "number" },
    },
    {
      name: "expectedRevision",
      description:
        "For continuation only: copy the revision named by the previous WEB_FETCH page. Required with a nonzero offset.",
      required: false,
      schema: { type: "string" },
    },
  ],
  validate: async () => isCodingWebFetchEnabled(),
  handler: async (
    _runtime: IAgentRuntime,
    _message: Memory,
    _state?: State,
    options?: unknown,
    _callback?: HandlerCallback,
  ): Promise<ActionResult> => {
    if (!isCodingWebFetchEnabled()) {
      return failureToActionResult({
        reason: "disabled",
        message: "WEB_FETCH is disabled via ELIZA_WEB_FETCH",
      });
    }
    const url = readStringParam(options, "url")?.trim();
    const extract = readStringParam(options, "extract")?.trim() || undefined;
    if (!url) {
      return failureToActionResult({
        reason: "missing_param",
        message: "url is required",
      });
    }
    const rawOffset = readParam<unknown>(options, "offset");
    const offset =
      rawOffset === undefined || rawOffset === null
        ? 0
        : typeof rawOffset === "number"
          ? rawOffset
          : typeof rawOffset === "string" && rawOffset.trim() !== ""
            ? Number(rawOffset)
            : Number.NaN;
    if (!Number.isSafeInteger(offset) || offset < 0) {
      return failureToActionResult({
        reason: "invalid_param",
        message: "offset must be a non-negative integer",
      });
    }
    const expectedRevision =
      readStringParam(options, "expectedRevision")?.trim() || undefined;
    if (offset > 0 && !expectedRevision) {
      return failureToActionResult({
        reason: "missing_param",
        message:
          "expectedRevision is required with a nonzero offset; copy it from the WEB_FETCH page that named this offset, or fetch again without offset",
      });
    }
    if (expectedRevision && !REVISION_PATTERN.test(expectedRevision)) {
      return failureToActionResult({
        reason: "invalid_param",
        message:
          "expectedRevision must be the 64-character revision named by a previous WEB_FETCH page",
      });
    }
    const pageChars = resolveWebFetchPageChars();
    if (expectedRevision) {
      const retained = recallBody(expectedRevision, url, extract);
      if (retained) return pagedBodyResult(retained, offset, pageChars);
    }

    try {
      const response = await guardedTextHttpRequest(url);
      const retrievedAt = new Date().toISOString();
      if (!response.ok) {
        const result = failureToActionResult(
          {
            reason: "io_error",
            message: withUpstreamFallbackHint(
              `HTTP ${response.status}`,
              url,
              response.status,
            ),
          },
          {
            action: "WEB_FETCH",
            url,
            final_url: response.url,
            status: response.status,
          },
        );
        return result;
      }

      const extracted = extractBody(
        response.text,
        response.contentType,
        extract,
      );
      const wellFormed = toWellFormedUnicode(extracted.value);
      const body: FetchedBody = {
        url,
        extract,
        text: wellFormed,
        revision: sha256Hex(wellFormed),
        kind: extracted.kind,
        ...(extracted.extractResolved !== undefined
          ? { extractResolved: extracted.extractResolved }
          : {}),
        metadata: {
          final_url: response.url,
          status: response.status,
          content_type: response.contentType,
          retrieved_at: retrievedAt,
        },
      };
      if (expectedRevision && body.revision !== expectedRevision) {
        return failureToActionResult(
          {
            reason: "stale_read",
            message: `the body at ${url} changed since revision ${expectedRevision.slice(0, 12)} (now ${body.revision.slice(0, 12)}), so its earlier pages cannot be continued exactly; fetch again without offset and expectedRevision to start a fresh read`,
          },
          {
            action: "WEB_FETCH",
            url,
            expected_revision: expectedRevision,
            current_revision: body.revision,
          },
        );
      }
      if (offset === 0 && wellFormed.length <= pageChars) {
        return successActionResult(wellFormed, bodyResultData(body));
      }
      rememberBody(body);
      return pagedBodyResult(body, offset, pageChars);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const result = failureToActionResult(
        { reason: "io_error", message: withUpstreamFallbackHint(message, url) },
        { action: "WEB_FETCH", url },
      );
      return result;
    }
  },
};

/**
 * Suggest another read source only when the requested endpoint is unavailable:
 * a 5xx, a 429 or a transport error (including an aborted request timeout) is
 * the endpoint's failure, not the request's, so the failure text names the
 * fallback and the planner tries it before reporting. A 4xx other than 429
 * (bad URL, blocked, gone) and a request rejected before it was sent (policy,
 * malformed URL) carry no hint because retrying elsewhere with the same idea
 * rarely helps.
 */
const TRANSPORT_FAILURE_PATTERN =
  /timeout|timed out|aborted|ECONN|ENOTFOUND|EAI_AGAIN|fetch failed|socket|network|reset|refused|unreachable/i;

function withUpstreamFallbackHint(
  message: string,
  url: string,
  status?: number,
): string {
  const upstream =
    status === undefined
      ? TRANSPORT_FAILURE_PATTERN.test(message)
      : status >= 500 || status === 429;
  if (!upstream) return message;
  let host = url;
  try {
    host = new URL(url).hostname;
  } catch {
    // error-policy:J3 An invalid URL remains visible as the failed request.
  }
  return `${message} — ${host} failed upstream; try another endpoint or WEB_SEARCH for the same value before telling the user it failed`;
}
