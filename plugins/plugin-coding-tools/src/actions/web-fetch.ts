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
 * Bytes read from an HTML or text response. A longer one is cut here and its
 * first window is returned with the cut facts: a page is useful well before
 * its end, and only the first window is kept for paging.
 */
const WEB_FETCH_MAX_BYTES = 256 * 1024;
/**
 * Bytes read from a JSON response (or any non-HTML one when extract is given),
 * which has to be read whole to be parsed. GitHub caps a release at 1,000
 * assets, and such a release object measures about 1.5 MB, so 8 MiB holds
 * /releases/latest and a releases page of up to five full releases. Reading,
 * parsing and re-serializing a real 7.7 MB releases page measured ~42 MB of
 * transient heap. A larger body is cut like text, and the result says how to
 * narrow the request.
 */
const WEB_FETCH_MAX_JSON_BYTES = 8 * 1024 * 1024;
/** Characters an extract built from several paths may hold. */
const MAX_JSON_EXTRACT_RESULT_CHARS = WEB_FETCH_MAX_JSON_BYTES;
/**
 * Paths one extract list is read for. Each miss is reported in the result
 * data, which is pasted into every later model call of the turn, so a list
 * that enumerates indexes one by one (the live runaway) must not become
 * thousands of miss reports; `*` reads a field from every item in one path.
 */
const MAX_JSON_EXTRACT_PATHS = 32;

/** Index of the quote closing the JSON string literal opened at `open`. */
function closingQuoteIndex(path: string, open: number): number {
  for (let index = open + 1; index < path.length; index++) {
    if (path[index] === "\\") index++;
    else if (path[index] === '"') return index;
  }
  return -1;
}

/**
 * A bare `*` segment: every item of an array, or every value of an object.
 * A key that is literally "*" is spelled as the string literal `"*"`.
 */
const ANY_SEGMENT: unique symbol = Symbol("*");
type PathSegment = string | typeof ANY_SEGMENT;

/**
 * Splits an extract path into property keys. A segment is bare text up to the
 * next "." or, with `quotedSegments`, a JSON string literal: the spelling
 * jsonOutline gives a key outside [\w$-] (`reactions."+1"`, `"a.b"`,
 * `"say \"hi\""`), so every outline path resolves exactly as written. A
 * segment that opens a quote but is not one whole literal stays bare text.
 */
function splitExtractPath(
  path: string,
  quotedSegments: boolean,
): PathSegment[] | undefined {
  if (path.length === 0 || path.length > MAX_JSON_EXTRACT_PATH_LENGTH)
    return undefined;
  const keys: PathSegment[] = [];
  let start = 0;
  for (;;) {
    let key: PathSegment | undefined;
    let end = -1;
    const close =
      quotedSegments && path[start] === '"'
        ? closingQuoteIndex(path, start)
        : -1;
    if (
      close !== -1 &&
      (close + 1 === path.length || path[close + 1] === ".")
    ) {
      try {
        key = JSON.parse(path.slice(start, close + 1)) as string;
        end = close + 1;
      } catch {
        // error-policy:J3 not a JSON string literal (e.g. a bad escape), so
        // the segment is read as bare text like any other.
        key = undefined;
      }
    }
    if (key === undefined) {
      const dot = path.indexOf(".", start);
      end = dot === -1 ? path.length : dot;
      key = path.slice(start, end);
      if (key.length === 0) return undefined;
      if (key === "*") key = ANY_SEGMENT;
    }
    if (typeof key === "string" && key.length > MAX_JSON_EXTRACT_SEGMENT_LENGTH)
      return undefined;
    keys.push(key);
    if (keys.length > MAX_JSON_EXTRACT_DEPTH) return undefined;
    if (end === path.length) return keys;
    start = end + 1;
  }
}

/** The extract path that names `keys`; the inverse of splitExtractPath. */
function formatExtractPath(keys: readonly PathSegment[]): string {
  return keys
    .map((key) =>
      key === ANY_SEGMENT
        ? "*"
        : /^[\w$-]+$/.test(key)
          ? key
          : JSON.stringify(key),
    )
    .join(".");
}

/**
 * Splits `extract` on the commas that separate paths, leaving a comma inside
 * a quoted segment (`"a,b".c`) to that segment.
 */
function splitExtractList(extract: string): string[] {
  const paths: string[] = [];
  let start = 0;
  let segmentStart = true;
  for (let index = 0; index < extract.length; index++) {
    const char = extract[index];
    if (char === '"' && segmentStart) {
      const close = closingQuoteIndex(extract, index);
      if (close !== -1) {
        index = close;
        segmentStart = false;
        continue;
      }
    }
    if (char === ",") {
      paths.push(extract.slice(start, index));
      start = index + 1;
    }
    if (char !== " ") segmentStart = char === "," || char === ".";
  }
  paths.push(extract.slice(start));
  return paths.map((path) => path.trim()).filter((path) => path.length > 0);
}

type PathResolution =
  | { value: unknown; keys: PathSegment[] }
  | { miss: string; depth: number };

/**
 * Walks `keys` from `root`. `*` maps the rest of the path over every item of
 * an array (keeping positions, null where an item lacks it) or every value of
 * an object, and resolves while at least one of them does. A miss names where
 * the walk stopped and what was there.
 */
function resolveJsonKeys(
  root: unknown,
  keys: readonly PathSegment[],
): PathResolution {
  const missAt = (at: number, current: unknown): PathResolution => {
    const key = keys[at] as PathSegment;
    const where =
      at === 0 ? "the response root" : formatExtractPath(keys.slice(0, at));
    const wanted =
      key === ANY_SEGMENT
        ? "items"
        : Array.isArray(current) && /^\d+$/.test(key)
          ? `index ${key}`
          : JSON.stringify(key);
    const mapped =
      Array.isArray(current) && key !== ANY_SEGMENT && !/^\d+$/.test(key)
        ? `; ${formatExtractPath([...keys.slice(0, at), ANY_SEGMENT, ...keys.slice(at)])} reads it from every item`
        : "";
    return {
      miss: `${where} is ${describeJsonValue(current)} with no ${wanted}${mapped}`,
      depth: at,
    };
  };
  const walk = (current: unknown, at: number): PathResolution => {
    if (at === keys.length) return { value: current, keys: [...keys] };
    if (current === null || typeof current !== "object")
      return missAt(at, current);
    const key = keys[at] as PathSegment;
    if (key === ANY_SEGMENT) {
      const entries: [string, unknown][] = Array.isArray(current)
        ? current.map((item, index) => [String(index), item])
        : Object.entries(current as Record<string, unknown>);
      let firstMiss: PathResolution | undefined;
      let hits = 0;
      const mapped = entries.map(([entryKey, item]): [string, unknown] => {
        const resolved = walk(item, at + 1);
        if ("miss" in resolved) {
          firstMiss ??= resolved;
          return [entryKey, null];
        }
        hits++;
        return [entryKey, resolved.value];
      });
      if (firstMiss && hits === 0) return firstMiss;
      return {
        value: Array.isArray(current)
          ? mapped.map(([, value]) => value)
          : Object.fromEntries(mapped),
        keys: [...keys],
      };
    }
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(current as object, key);
    } catch {
      return missAt(at, current);
    }
    if (!descriptor || !("value" in descriptor)) return missAt(at, current);
    return walk(descriptor.value, at + 1);
  };
  return walk(root, 0);
}

/**
 * Resolves an extract path in the outline's own syntax first. A path that
 * misses is then read with every "." as a separator (a key that really begins
 * with a quote keeps its literal meaning), and last as a JSONPath spelling of
 * array items (`current_condition[0]`, `$.items[2].name`, `$[*].name`), so a
 * key that really contains brackets is never reinterpreted while it exists.
 * A miss reports the reading that got furthest.
 */
function resolveExtractPath(root: unknown, path: string): PathResolution {
  const dotted = path
    .replace(/^\$(?=\.|\[|$)/, "")
    .replace(/\[(\d+|\*)\]/g, ".$1")
    .replace(/^\./, "");
  const candidates = [
    splitExtractPath(path, true),
    path.includes('"') ? splitExtractPath(path, false) : undefined,
    dotted !== path ? splitExtractPath(dotted, true) : undefined,
  ];
  let furthest: { miss: string; depth: number } | undefined;
  for (const keys of candidates) {
    if (!keys) continue;
    const resolved = resolveJsonKeys(root, keys);
    if ("value" in resolved) return resolved;
    if (!furthest || resolved.depth > furthest.depth) furthest = resolved;
  }
  return (
    furthest ?? {
      miss: `not a valid path (an empty segment, over ${MAX_JSON_EXTRACT_DEPTH} segments, a segment over ${MAX_JSON_EXTRACT_SEGMENT_LENGTH} characters, or over ${MAX_JSON_EXTRACT_PATH_LENGTH} characters)`,
      depth: -1,
    }
  );
}

type WebFetchKind = "html" | "json" | "text";

interface ExtractedBody {
  value: string;
  kind: WebFetchKind;
  extractResolved?: boolean;
  /** Outline-syntax path of the single JSON value `value` holds. */
  extractPath?: string;
  /** `value` was built by extract: a `*` mapping or several paths. */
  extractBuilt?: boolean;
  /** Each extract path that did not resolve, with where it stopped. */
  extractMisses?: Record<string, string>;
}

/**
 * Applies `extract` to parsed JSON. One path (tried whole first, so a key
 * that really contains a comma keeps its meaning) yields its value; several
 * comma-separated paths yield an object keyed by path as written. The built
 * object is held to MAX_JSON_EXTRACT_RESULT_CHARS so repeated paths cannot
 * multiply the body; a path that would pass it is reported, not dropped.
 * Only the first MAX_JSON_EXTRACT_PATHS paths are read; the rest are reported
 * as one entry, so the misses stay as small as the list allowed.
 */
function extractJson(parsed: unknown, extract: string): ExtractedBody {
  const whole = resolveExtractPath(parsed, extract);
  if ("value" in whole) {
    const built = whole.keys.includes(ANY_SEGMENT);
    return {
      value: JSON.stringify(whole.value),
      kind: "json",
      extractResolved: true,
      ...(built
        ? { extractBuilt: true }
        : { extractPath: formatExtractPath(whole.keys) }),
    };
  }
  const listed = [...new Set(splitExtractList(extract))];
  // One path with stray commas ("tag_name,") reads as that path.
  if (listed.length === 1 && listed[0] !== extract) {
    return extractJson(parsed, listed[0] as string);
  }
  const paths = listed.slice(0, MAX_JSON_EXTRACT_PATHS);
  const misses = new Map<string, string>();
  const entries: string[] = [];
  if (paths.length < 2) misses.set(extract, whole.miss);
  else {
    let chars = 2;
    for (const path of paths) {
      const resolved = resolveExtractPath(parsed, path);
      if ("miss" in resolved) {
        misses.set(path, resolved.miss);
        continue;
      }
      const entry = `${JSON.stringify(path)}:${JSON.stringify(resolved.value)}`;
      if (chars + entry.length + 1 > MAX_JSON_EXTRACT_RESULT_CHARS) {
        misses.set(
          path,
          `not included: with it the extract result would pass ${MAX_JSON_EXTRACT_RESULT_CHARS} characters; ask for it in a call of its own`,
        );
        continue;
      }
      entries.push(entry);
      chars += entry.length + 1;
    }
  }
  const unread = listed.length - paths.length;
  if (unread > 0) {
    misses.set(
      `(${unread} more paths)`,
      `not read: extract reads at most ${MAX_JSON_EXTRACT_PATHS} paths and this one lists ${listed.length}; * reads a field from every item in one path (*.name), so never list indexes one by one`,
    );
  }
  const extractMisses = Object.fromEntries(misses);
  // A path list that resolves nowhere must not hard-fail the fetch: fall
  // back to the full JSON so the model can still read it, with every miss
  // reported so the whole document is never mistaken for the fields asked for.
  if (entries.length === 0) {
    return {
      value: JSON.stringify(parsed),
      kind: "json",
      extractResolved: false,
      extractMisses,
    };
  }
  return {
    value: `{${entries.join(",")}}`,
    kind: "json",
    extractResolved: misses.size === 0,
    extractBuilt: true,
    ...(misses.size > 0 ? { extractMisses } : {}),
  };
}

/** Whether a response of this type is read under the JSON byte ceiling. */
function readsAsJson(
  contentType: string,
  extract: string | undefined,
): boolean {
  const type = contentType.toLowerCase();
  return (
    type.includes("json") || (extract !== undefined && !type.includes("html"))
  );
}

function extractBody(
  body: string,
  contentType: string,
  extract: string | undefined,
): ExtractedBody {
  const type = contentType.toLowerCase();
  const trimmed = body.trim();
  const unresolved = extract ? { extractResolved: false } : {};
  if (type.includes("html")) {
    return { value: htmlToReadableText(body), kind: "html", ...unresolved };
  }
  // extract names a JSON path, so a body served as text/plain (raw files)
  // that looks like JSON is parsed for it.
  if (
    type.includes("json") ||
    ((!type || extract !== undefined) &&
      (trimmed.startsWith("{") || trimmed.startsWith("[")))
  ) {
    try {
      const parsed = JSON.parse(body) as unknown;
      return extract
        ? extractJson(parsed, extract)
        : { value: JSON.stringify(parsed), kind: "json" };
    } catch {
      // error-policy:J4 Malformed JSON falls back to raw text extraction rather than failing
      return { value: body.trim(), kind: "text", ...unresolved };
    }
  }
  return { value: body.trim(), kind: "text", ...unresolved };
}

/**
 * The bounded first window of a response cut at its byte ceiling. It ended
 * early, so it is never parsed as JSON; HTML still becomes readable text.
 */
function cutBody(
  body: string,
  contentType: string,
  extract: string | undefined,
): ExtractedBody {
  let end = Math.min(body.length, WEB_FETCH_MAX_BYTES);
  if (end < body.length && isHighSurrogate(body.charCodeAt(end - 1))) end--;
  const window = body.slice(0, end);
  const html = contentType.toLowerCase().includes("html");
  return {
    value: html ? htmlToReadableText(window) : window.trim(),
    kind: html ? "html" : "text",
    ...(extract ? { extractResolved: false } : {}),
  };
}

/** Characters of extracted body one WEB_FETCH result carries into the model. */
export const DEFAULT_WEB_FETCH_PAGE_CHARS = 16_000;
const MIN_WEB_FETCH_PAGE_CHARS = 1_000;
const MAX_WEB_FETCH_PAGE_CHARS = 1_000_000;
const CONTINUATION_TTL_MS = 15 * 60_000;
const CONTINUATION_MAX_ENTRIES = 8;
/**
 * Characters all retained bodies may hold together (two bodies at the JSON
 * ceiling); the most recent body is always kept.
 */
const CONTINUATION_MAX_CHARS = 2 * WEB_FETCH_MAX_JSON_BYTES;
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
  /** Outline-syntax path of the JSON value `text` holds, when extract resolved. */
  extractPath?: string;
  /** `text` was built by extract (a `*` mapping or several paths). */
  extractBuilt?: boolean;
  extractMisses?: Record<string, string>;
  /** Set when reading stopped at the byte ceiling; `text` is its first window. */
  cut?: {
    bytesRead: number;
    maxBytes: number;
    declaredBytes?: number;
    /** Read under the JSON ceiling, to be parsed. */
    json: boolean;
  };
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
 * Entries belong to the agent and room that fetched them; any other reader
 * gets a fresh fetch that must hash to the same revision.
 */
const continuationBodies = new Map<
  string,
  { body: FetchedBody; expiresAt: number }
>();

function continuationKey(
  scope: string,
  revision: string,
  url: string,
  extract: string | undefined,
): string {
  return `${scope}\u0000${revision}\u0000${url}\u0000${extract ?? ""}`;
}

function continuationScope(runtime: IAgentRuntime, message: Memory): string {
  return `${runtime.agentId ?? ""}\u0000${message.roomId ?? ""}`;
}

function rememberBody(scope: string, body: FetchedBody): void {
  const key = continuationKey(scope, body.revision, body.url, body.extract);
  continuationBodies.delete(key);
  continuationBodies.set(key, {
    body,
    expiresAt: Date.now() + CONTINUATION_TTL_MS,
  });
  let chars = 0;
  for (const entry of continuationBodies.values()) {
    chars += entry.body.text.length;
  }
  while (
    continuationBodies.size > 1 &&
    (continuationBodies.size > CONTINUATION_MAX_ENTRIES ||
      chars > CONTINUATION_MAX_CHARS)
  ) {
    const [oldest, entry] = continuationBodies.entries().next().value ?? [];
    if (oldest === undefined || entry === undefined) break;
    continuationBodies.delete(oldest);
    chars -= entry.body.text.length;
  }
}

function recallBody(
  scope: string,
  revision: string,
  url: string,
  extract: string | undefined,
): FetchedBody | undefined {
  const now = Date.now();
  for (const [key, entry] of continuationBodies) {
    if (entry.expiresAt <= now) continuationBodies.delete(key);
  }
  const key = continuationKey(scope, revision, url, extract);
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
 * their length and first item. `basePath` is where `value` sits in the
 * response, so the listed paths resolve from the response root as written.
 */
function jsonOutline(value: unknown, basePath: string): string {
  const lines = [`${basePath || "(root)"}: ${describeJsonValue(value)}`];
  const queue: { path: string; value: unknown; depth: number }[] = [
    { path: basePath, value, depth: 0 },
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
      const segment = formatExtractPath([key]);
      const childPath = path ? `${path}.${segment}` : segment;
      lines.push(`${childPath}: ${describeJsonValue(child)}`);
      queue.push({ path: childPath, value: child, depth: depth + 1 });
    }
  }
  if (unlisted > 0) lines.push(`(${unlisted} more paths not listed)`);
  return lines.join("\n");
}

/** The exact facts of a cut response and how to get a body that fits. */
function describeCut(cut: NonNullable<FetchedBody["cut"]>, kept: number) {
  const size =
    cut.declaredBytes !== undefined
      ? `${cut.declaredBytes} bytes`
      : "size not declared";
  const json = cut.json
    ? " A JSON body is parsed only when read whole, so this one was not parsed and extract did not apply."
    : "";
  return `The response body (${size}) is larger than the ${cut.maxBytes}-byte read ceiling for ${cut.json ? "JSON" : "HTML and text"}: reading stopped at ${cut.bytesRead} bytes and only its first ${kept} characters were kept for paging; nothing after them was read.${json} To get the rest, narrow the request: a more specific URL, a single-item endpoint, or fewer items per page (per_page/limit).`;
}

function extractNote(body: FetchedBody): string {
  if (body.cut) {
    return `extract "${body.extract}" did not apply: the response was cut at its read ceiling, so it was not parsed`;
  }
  if (body.kind !== "json") {
    return `extract "${body.extract}" did not resolve (the response is ${body.kind}, not JSON); the whole response body is returned instead of that field`;
  }
  return body.extractBuilt
    ? "some extract paths did not resolve (each is in extract_unresolved with where it stopped); the body holds only the paths that did"
    : `extract "${body.extract}" did not resolve (see extract_unresolved for where it stopped); the whole response body is returned instead of the fields asked for`;
}

/**
 * `truncated` is true exactly when the result's readView is
 * partial-recoverable: characters after this text exist and are not shown.
 * `response_truncated` is the separate fact that reading stopped at the byte
 * ceiling, so nothing past the kept window exists to page.
 * `supersededRevision` is the stale revision an offset-0 read replaced.
 */
function bodyResultData(
  body: FetchedBody,
  truncated: boolean,
  supersededRevision?: string,
): Record<string, unknown> {
  return {
    action: "WEB_FETCH",
    url: body.url,
    ...body.metadata,
    retrieved_at_basis:
      "HTTP retrieval completed; not the source publication or market update time",
    kind: body.kind,
    truncated,
    ...(body.cut
      ? {
          response_truncated: true,
          bytes_read: body.cut.bytesRead,
          byte_ceiling: body.cut.maxBytes,
          ...(body.cut.declaredBytes !== undefined
            ? { declared_bytes: body.cut.declaredBytes }
            : {}),
        }
      : {}),
    ...(supersededRevision ? { superseded_revision: supersededRevision } : {}),
    ...(body.extract !== undefined && body.extractResolved !== undefined
      ? {
          extract_resolved: body.extractResolved,
          ...(body.extractResolved ? {} : { extract_note: extractNote(body) }),
          ...(body.extractMisses
            ? { extract_unresolved: body.extractMisses }
            : {}),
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
  supersededRevision?: string,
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
  const superseded = supersededRevision
    ? ` The body changed since revision ${supersededRevision.slice(0, 12)}, so this is a fresh read at a new revision; do not join it with pages of the old one.`
    : "";
  const jsonHint =
    body.kind !== "json"
      ? ""
      : body.extractBuilt
        ? ` This body is what extract ${JSON.stringify(body.extract)} built; to shorten it, ask for fewer or deeper paths, or an index in place of *.`
        : body.extractPath
          ? ` This body is the JSON value at extract path ${body.extractPath}. To read one field of it whole instead, pass extract with the field's full path from the response root (${body.extractPath}.<field path>, array indexes as numbers).`
          : ' To read only the fields you need instead, pass extract: a dotted path (array indexes as numbers, e.g. "0.name"), * for every item ("*.name"), or several paths comma-separated ("*.name, *.id").';
  const cutNote = body.cut ? ` ${describeCut(body.cut, total)}` : "";
  const header = hasMore
    ? `[WEB_FETCH partial body: ${shown}.${earlier}${superseded}${cutNote} The remaining ${total - end} characters are not shown here; they are kept exactly for continuation. Read the next page with WEB_FETCH ${nextCall}.${jsonHint}]`
    : body.cut
      ? `[WEB_FETCH partial body: ${shown}; last page that was read.${earlier}${superseded}${cutNote}]`
      : start > 0
        ? `[WEB_FETCH partial body: ${shown}; final page.${earlier}]`
        : `[WEB_FETCH body: ${shown}; complete.]`;
  let outline = "";
  if (hasMore && start === 0 && body.kind === "json" && !body.extractBuilt) {
    try {
      outline = `JSON outline (${body.extractPath ? "full extract path from the response root" : "extract path"}: type):\n${jsonOutline(JSON.parse(body.text), body.extractPath ?? "")}\n`;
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
      // A cut response's own length is unknown, so it carries no total.
      range: { unit: "fragment", start, end, ...(body.cut ? {} : { total }) },
      hasPrevious: start > 0,
      hasMore,
      ...(hasMore ? { nextOffset: end } : {}),
      revision: body.revision,
      completeness: hasMore
        ? "partial-recoverable"
        : body.cut
          ? "partial-source-loss"
          : "complete",
      sliceSha256: sha256Hex(page),
      sourceSha256: body.revision,
      ...(body.cut && !hasMore
        ? {
            reason: `response body cut at the ${body.cut.maxBytes}-byte read ceiling`,
          }
        : {}),
    },
  });
  logger.debug(
    `[WEB_FETCH] paged ${body.url} ${start}-${end}/${total} revision=${body.revision.slice(0, 12)}`,
  );
  return successActionResult(`${header}\n${outline}\n${page}`, {
    ...bodyResultData(body, hasMore, supersededRevision),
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
    "Fetch one specific public HTTPS URL and return readable text. Supports HTML extraction, JSON, and plain text. Prefer this over WEB_SEARCH for live NOW-values (spot prices, exchange rates, current weather) by constructing the live API URL yourself. A long body returns one page plus the exact call (offset, expectedRevision) that reads the next page. Reads up to 256 KB of HTML/text and 8 MB of JSON; a larger body returns its first window and says it was cut. Blocks private/internal hosts, redirects to private/internal hosts, non-HTTPS URLs, binary content, and timeouts.",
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
        'Optional JSON fields to return instead of the whole JSON body. A dotted path, array indexes as numbers (0.name); * maps over every array item or object value (*.tag_name), so never list indexes one by one; several paths comma-separated return an object keyed by path ("*.tag_name, *.prerelease"). Quote a key with "." or "," as a JSON string ("a.b").',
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
    runtime: IAgentRuntime,
    message: Memory,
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
    const scope = continuationScope(runtime, message);
    if (expectedRevision) {
      const retained = recallBody(scope, expectedRevision, url, extract);
      if (retained) return pagedBodyResult(retained, offset, pageChars);
    }

    try {
      const response = await guardedTextHttpRequest(url, {
        maxBytes: (contentType) =>
          readsAsJson(contentType, extract)
            ? WEB_FETCH_MAX_JSON_BYTES
            : WEB_FETCH_MAX_BYTES,
        truncateAtLimit: true,
      });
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

      const extracted = response.truncated
        ? cutBody(response.text, response.contentType, extract)
        : extractBody(response.text, response.contentType, extract);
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
        ...(extracted.extractPath !== undefined
          ? { extractPath: extracted.extractPath }
          : {}),
        ...(extracted.extractBuilt ? { extractBuilt: true } : {}),
        ...(extracted.extractMisses
          ? { extractMisses: extracted.extractMisses }
          : {}),
        ...(response.truncated
          ? {
              cut: {
                bytesRead: response.bytesRead,
                maxBytes: response.maxBytes,
                ...(response.declaredBytes !== undefined
                  ? { declaredBytes: response.declaredBytes }
                  : {}),
                json: readsAsJson(response.contentType, extract),
              },
            }
          : {}),
        metadata: {
          final_url: response.url,
          status: response.status,
          content_type: response.contentType,
          retrieved_at: retrievedAt,
        },
      };
      // A changed body cannot continue a read past its start, but page 0 has
      // no earlier pages to disagree with: serve it at the new revision.
      const supersededRevision =
        expectedRevision && body.revision !== expectedRevision
          ? expectedRevision
          : undefined;
      if (supersededRevision && offset > 0) {
        return failureToActionResult(
          {
            reason: "stale_read",
            message: `the body at ${url} changed since revision ${supersededRevision.slice(0, 12)} (now ${body.revision.slice(0, 12)}), so its earlier pages cannot be continued exactly; fetch again without offset and expectedRevision to start a fresh read`,
          },
          {
            action: "WEB_FETCH",
            url,
            expected_revision: supersededRevision,
            current_revision: body.revision,
          },
        );
      }
      // A cut body always pages: its header carries the cut facts.
      if (offset === 0 && !body.cut && wellFormed.length <= pageChars) {
        return successActionResult(
          wellFormed,
          bodyResultData(body, false, supersededRevision),
        );
      }
      rememberBody(scope, body);
      return pagedBodyResult(body, offset, pageChars, supersededRevision);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const result = failureToActionResult(
        { reason: "io_error", message: withUpstreamFallbackHint(detail, url) },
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
