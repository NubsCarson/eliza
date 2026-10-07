/**
 * WEB_FETCH coverage for the coding-tools plugin: planned admission, SSRF
 * rejection, redirect revalidation, byte caps, timeout/error surfacing, HTML
 * extraction, binary rejection, and stable success metadata. The HTTP layer is
 * injected so tests run without real DNS or network.
 */

import { createHash } from "node:crypto";
import {
  type ActionParameters,
  type ActionResult,
  executePlannedToolCall,
  type IAgentRuntime,
  isReadView,
  type Memory,
  type ReadView,
  type State,
} from "@elizaos/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetWebHttpTestOverrides,
  __setWebHttpFetchImplForTests,
  __setWebHttpLookupFnForTests,
  __setWebHttpPinnedFetchImplForTests,
} from "../lib/web-http.js";
import {
  __resetWebFetchContinuationsForTests,
  DEFAULT_WEB_FETCH_PAGE_CHARS,
  htmlToReadableText,
  webFetchAction,
} from "./web-fetch.js";

vi.mock("@elizaos/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@elizaos/core")>();
  const logger = {
    ...actual.logger,
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  };
  return { ...actual, logger, createLogger: () => logger, elizaLogger: logger };
});

const PUBLIC_IP = "93.184.216.34";

async function runFetch(
  parameters: ActionParameters,
  roomId?: string,
): Promise<ActionResult> {
  const result = await webFetchAction.handler(
    { agentId: "web-fetch-agent" } as IAgentRuntime,
    (roomId === undefined ? {} : { roomId }) as Memory,
    {} as State,
    { parameters },
  );
  if (!result) throw new Error("handler returned no result");
  return result;
}

function usePinnedRoutes(routes: Record<string, Response>): void {
  __setWebHttpLookupFnForTests(async (hostname) => {
    if (hostname === "private.example.test") {
      return [{ address: "10.0.0.7", family: 4 }];
    }
    return [{ address: PUBLIC_IP, family: 4 }];
  });
  __setWebHttpPinnedFetchImplForTests(async ({ url, init }) => {
    init.signal?.throwIfAborted();
    const response = routes[url.toString()];
    if (!response) throw new Error(`unhandled URL ${url.toString()}`);
    return response;
  });
}

beforeEach(() => {
  vi.stubEnv("ELIZA_WEB_FETCH", undefined);
  vi.stubEnv("ELIZA_WEB_FETCH_PAGE_CHARS", undefined);
});
afterEach(() => {
  __resetWebHttpTestOverrides();
  __resetWebFetchContinuationsForTests();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("coding-tools WEB_FETCH", () => {
  it("records completion time without treating the upstream Date header as source freshness", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-17T17:19:38.000Z"));
    __setWebHttpLookupFnForTests(async () => [
      { address: PUBLIC_IP, family: 4 },
    ]);
    __setWebHttpPinnedFetchImplForTests(async () => {
      vi.setSystemTime(new Date("2026-09-17T17:19:41.000Z"));
      return new Response('{"price":42}', {
        headers: {
          "content-type": "application/json",
          date: "Wed, 16 Sep 2026 12:00:00 GMT",
        },
      });
    });

    const result = await runFetch({ url: "https://public.example.test/data" });
    expect(result.success).toBe(true);
    expect(result.text).toBe('{"price":42}');
    expect(result.data).toMatchObject({
      retrieved_at: "2026-09-17T17:19:41.000Z",
      retrieved_at_basis:
        "HTTP retrieval completed; not the source publication or market update time",
    });
  });

  it("names the alternative read tool after the guard's deadline aborts the request", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let dispatched = 0;
    let timeoutSignal: AbortSignal | undefined;
    __setWebHttpLookupFnForTests(async () => [
      { address: "93.184.216.34", family: 4 },
    ]);
    __setWebHttpPinnedFetchImplForTests(async ({ init }) => {
      dispatched += 1;
      const signal = init.signal;
      if (!signal) throw new Error("Guard did not provide its deadline signal");
      timeoutSignal = signal;
      signal.throwIfAborted();
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
    });
    const pending = runFetch({ url: "https://public.example.test/stalled" });
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(dispatched).toBe(1);
    expect(timeoutSignal?.aborted).toBe(true);
    expect(timeoutSignal?.reason).toMatchObject({ name: "AbortError" });
    expect(result).toMatchObject({ success: false });
    expect(result?.text).toMatch(/aborted/iu);
    expect(result?.text).toContain("WEB_SEARCH");
  });

  it.each([
    ["web", "ADMIN", true],
    ["web", "USER", false],
    ["general", "ADMIN", false],
  ] as const)(
    "dispatches from %s as %s only when admitted",
    async (context, role, allowed) => {
      const fetch = vi.fn(async () => new Response("fetched"));
      __setWebHttpLookupFnForTests(async () => [
        { address: PUBLIC_IP, family: 4 },
      ]);
      __setWebHttpPinnedFetchImplForTests(fetch);
      const runtime = {
        agentId: "web-fetch-agent",
        actions: [webFetchAction],
        getRoom: async () => ({ worldId: "web-fetch-world" }),
        getWorld: async () => ({ metadata: { roles: { reader: role } } }),
        getEntityById: async () => null,
        getSetting: () => null,
        getService: () => null,
        logger: {
          debug: vi.fn(),
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
        },
      } as unknown as IAgentRuntime;
      const result = await executePlannedToolCall(
        runtime,
        {
          message: {
            entityId: "reader",
            roomId: "web-fetch",
            content: { text: "fetch a page" },
          } as Memory,
          activeContexts: [context],
          userRoles: [role],
        },
        {
          name: "WEB_FETCH",
          params: { url: "https://public.example.test/page" },
        },
      );
      expect(result.success, JSON.stringify(result)).toBe(allowed);
      expect(fetch).toHaveBeenCalledTimes(allowed ? 1 : 0);
      if (allowed) expect(result.text).toBe("fetched");
    },
  );

  it("rejects private literal IP targets before any request is sent", async () => {
    __setWebHttpFetchImplForTests(async () => {
      throw new Error("fetch should not run");
    });

    const result = await runFetch({ url: "https://10.0.0.1/metadata" });

    expect(result.success).toBe(false);
    expect(result.text).toContain("private");
  });

  it("rejects redirects to private-resolving hosts", async () => {
    usePinnedRoutes({
      "https://public.example.test/start": new Response("", {
        status: 302,
        headers: { location: "https://private.example.test/secret" },
      }),
    });

    const result = await runFetch({ url: "https://public.example.test/start" });

    expect(result.success).toBe(false);
    expect(result.text).toContain("private");
  });

  it("rejects redirects that downgrade HTTPS to plaintext HTTP without requesting the plaintext hop", async () => {
    const requested: string[] = [];
    __setWebHttpLookupFnForTests(async () => [
      { address: PUBLIC_IP, family: 4 },
    ]);
    __setWebHttpPinnedFetchImplForTests(async ({ url }) => {
      requested.push(url.toString());
      if (url.toString() === "https://public.example.test/start") {
        return new Response("", {
          status: 302,
          headers: { location: "http://public.example.test/plaintext" },
        });
      }
      throw new Error(`unexpected request to ${url.toString()}`);
    });

    const result = await runFetch({ url: "https://public.example.test/start" });

    expect(result.success).toBe(false);
    expect(result.text).toContain("redirect downgrade");
    // The plaintext hop must be rejected BEFORE any request is issued to it.
    expect(requested).toEqual(["https://public.example.test/start"]);
  });

  it("honors the ELIZA_WEB_FETCH kill switch at validate and handler entry", async () => {
    vi.stubEnv("ELIZA_WEB_FETCH", "0");
    const fetch = vi.fn(async () => new Response("must not dispatch"));
    __setWebHttpFetchImplForTests(fetch);
    expect(
      await webFetchAction.validate(
        {} as IAgentRuntime,
        {} as Memory,
        {} as State,
      ),
    ).toBe(false);
    const result = await runFetch({ url: "https://public.example.test/x" });
    expect(result.success).toBe(false);
    expect(result.text).toContain("disabled");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("returns the first window of a text response past its 256 KB ceiling with the exact cut facts", async () => {
    usePinnedRoutes({
      "https://public.example.test/large.txt": new Response(
        "x".repeat(300_000),
        {
          status: 200,
          headers: { "content-type": "text/plain", "content-length": "300000" },
        },
      ),
    });

    const result = await runFetch({
      url: "https://public.example.test/large.txt",
    });

    expect(result.success, result.text).toBe(true);
    expect(result.text).toMatch(
      /^\[WEB_FETCH partial body: characters 0-16000 of 262144 \(text\)\. The response body \(300000 bytes\) is larger than the 262144-byte read ceiling for HTML and text: reading stopped at 262144 bytes and only its first 262144 characters were kept for paging; nothing after them was read\. To get the rest, narrow the request: /,
    );
    expect(result.text).not.toContain("x".repeat(16_001));
    expect(result.data).toMatchObject({
      kind: "text",
      truncated: true,
      response_truncated: true,
      bytes_read: 262_144,
      byte_ceiling: 262_144,
      declared_bytes: 300_000,
    });
  });

  it.each([
    [
      "long response with a surrogate pair",
      `${"a".repeat(7_999)}🦊${"b".repeat(100)}`,
    ],
    ["trailing emoji", `${"a".repeat(100)}🦊`],
  ])("returns the complete well-formed %s", async (_label, text) => {
    usePinnedRoutes({
      "https://public.example.test/unicode": new Response(text, {
        headers: { "content-type": "text/plain" },
      }),
    });
    const result = await runFetch({
      url: "https://public.example.test/unicode",
    });
    expect(result.success).toBe(true);
    expect(result.text).toBe(text);
    expect(result.text?.isWellFormed()).toBe(true);
  });

  it("names the WEB_SEARCH fallback on an upstream 5xx (live sweep: wttr.in HTTP 500)", async () => {
    usePinnedRoutes({
      "https://wttr.in/Austin,Texas?format=j1": new Response("boom", {
        status: 500,
        headers: { "content-type": "text/plain" },
      }),
    });
    const result = await runFetch({
      url: "https://wttr.in/Austin,Texas?format=j1",
    });
    expect(result.success).toBe(false);
    expect(result.text).toContain("HTTP 500");
    expect(result.text).toContain("wttr.in failed upstream");
    expect(result.text).toContain("WEB_SEARCH");
    expect(result.data).toMatchObject({ status: 500 });
  });

  it("carries no fallback hint on a plain 4xx", async () => {
    usePinnedRoutes({
      "https://public.example.test/missing": new Response("nope", {
        status: 404,
        headers: { "content-type": "text/plain" },
      }),
    });
    const result = await runFetch({
      url: "https://public.example.test/missing",
    });
    expect(result.success).toBe(false);
    expect(result.text).toContain("HTTP 404");
    expect(result.text).not.toContain("WEB_SEARCH");
  });

  it("surfaces timeout-style fetch errors honestly", async () => {
    __setWebHttpLookupFnForTests(async () => [
      { address: PUBLIC_IP, family: 4 },
    ]);
    __setWebHttpPinnedFetchImplForTests(async () => {
      throw new Error("request aborted by timeout");
    });

    const result = await runFetch({ url: "https://public.example.test/slow" });

    expect(result.success).toBe(false);
    expect(result.text).toContain("request aborted by timeout");
    expect(result.text).toContain("WEB_SEARCH");
  });

  it("extracts useful readable text from HTML instead of raw markup", async () => {
    usePinnedRoutes({
      "https://public.example.test/page": new Response(
        "<html><head><title>Docs &amp; API</title><style>.x{}</style></head><body><h1>Hello</h1><script>bad()</script><p>Readable <b>text</b>.</p></body></html>",
        {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        },
      ),
    });

    const result = await runFetch({ url: "https://public.example.test/page" });

    expect(result.success).toBe(true);
    expect(result.text).toContain("Docs & API");
    expect(result.text).toContain("Hello");
    expect(result.text).toContain("Readable text.");
    expect(result.text).not.toContain("<h1>");
    expect(result.text).not.toContain("bad()");
    expect(result.data).toMatchObject({ kind: "html" });
  });

  it("rejects declared binary content types and cancels the rejected body", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
      start(controller) {
        controller.enqueue(new TextEncoder().encode("binary bytes"));
      },
    });
    usePinnedRoutes({
      "https://public.example.test/image": new Response(body, {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    });

    const result = await runFetch({ url: "https://public.example.test/image" });

    expect(result.success).toBe(false);
    expect(result.text).toContain("Unsupported content type");
    expect(cancelled).toBe(true);
  });

  it("extracts a JSON path and returns stable metadata", async () => {
    usePinnedRoutes({
      "https://public.example.test/data": new Response(
        JSON.stringify({ data: { price: 42 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    });

    const result = await runFetch({
      url: "https://public.example.test/data",
      extract: "data.price",
    });

    expect(result.success).toBe(true);
    expect(result.text).toBe("42");
    expect(result.data).toMatchObject({
      action: "WEB_FETCH",
      url: "https://public.example.test/data",
      final_url: "https://public.example.test/data",
      status: 200,
      kind: "json",
      truncated: false,
    });
  });

  it("decodes valid numeric and named HTML entities in readable text", () => {
    expect(htmlToReadableText("<p>&#65; &#x41; &amp; &lt; &gt;</p>")).toBe(
      "A A & < >",
    );
    expect(htmlToReadableText("<p>&quot;&apos;&nbsp;x</p>")).toBe("\"' x");
    expect(
      htmlToReadableText(
        "<p>&mdash; &copy; &rsquo; &euro; &hellip; &trade;</p>",
      ),
    ).toBe("— © ’ € … ™");
  });

  it("decodes the numeric nbsp spellings to the same readable space as &nbsp;", () => {
    // &#160; and &#xA0; are the same character as &nbsp;; the readable-text
    // contract (#33991) requires all three spellings to collapse equally.
    expect(htmlToReadableText("<p>a&#160;b</p>")).toBe("a b");
    expect(htmlToReadableText("<p>a&#xA0;b</p>")).toBe("a b");
    expect(htmlToReadableText("<td>Price&#160;&#160;:$5</td>")).toBe(
      "Price:$5",
    );
    // The named spelling stays readable too (regression pin).
    expect(htmlToReadableText("<td>Price&nbsp;&nbsp;:$5</td>")).toBe(
      "Price:$5",
    );
  });

  it("removes browser-tokenized and unclosed script/style blocks", () => {
    expect(
      htmlToReadableText(
        "<p>visible</p><script>steal()</script:lookalike>still-script</sCrIpT data-x=1><style>hidden{}</style=lookalike>still-style</style/ignored><p>after</p><script>unclosed",
      ),
    ).toBe("visible\n\nafter");
  });

  it("degrades invalid numeric entities without throwing and keeps surrounding text", () => {
    // Invalid scalar values must remain literal instead of hard-failing the
    // fetch or introducing an unpaired UTF-16 surrogate into readable text.
    const hex = htmlToReadableText("<p>hello &#x110000; world</p>");
    expect(hex).toContain("hello");
    expect(hex).toContain("world");
    expect(hex).toContain("&#x110000;");

    const dec = htmlToReadableText("<p>hi &#1114112; there</p>");
    expect(dec).toContain("hi");
    expect(dec).toContain("there");
    expect(dec).toContain("&#1114112;");

    expect(htmlToReadableText("<p>&#xD800; &#55296;</p>")).toBe(
      "&#xD800; &#55296;",
    );
    expect(htmlToReadableText("<p>&#xDFFF; &#57343;</p>")).toBe(
      "&#xDFFF; &#57343;",
    );
  });

  it("degrades a malformed numeric entity to readable text through the handler instead of io_error", async () => {
    usePinnedRoutes({
      "https://public.example.test/bad-entity": new Response(
        "<html><body><p>alpha &#x110000; omega</p></body></html>",
        {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        },
      ),
    });

    const result = await runFetch({
      url: "https://public.example.test/bad-entity",
    });

    // On unpatched develop htmlToReadableText throws RangeError, which the
    // handler surfaces as an io_error failure. The fix keeps the fetch success.
    expect(result.success).toBe(true);
    expect(result.text).toContain("alpha");
    expect(result.text).toContain("omega");
    expect(result.data).toMatchObject({ kind: "html" });
  });
});

describe("coding-tools WEB_FETCH extract bounds", () => {
  it("extracts a valid nested path", async () => {
    usePinnedRoutes({
      "https://public.example.test/bounded": new Response(
        JSON.stringify({ a: { b: { c: 123 } } }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    });
    const result = await runFetch({
      url: "https://public.example.test/bounded",
      extract: "a.b.c",
    });
    expect(result.success).toBe(true);
    expect(result.text).toBe("123");
  });

  const deep = Array.from({ length: 17 }, (_, index) => `k${index}`);
  const longPath = Array.from({ length: 5 }, () => "a".repeat(205));
  const longSegment = "x".repeat(257);
  const nestedBody = (segments: string[]) =>
    segments.reduceRight(
      (body, key) => `{${JSON.stringify(key)}:${body}}`,
      "42",
    );

  it.each([
    ["missing property", '{"data":{"price":42}}', "data.missing"],
    ["primitive parent", '{"a":1}', "a.missing"],
    ["empty segment", nestedBody(["a", "", "b"]), "a..b"],
    ["depth above 16", nestedBody(deep), deep.join(".")],
    ["segment above 256", nestedBody([longSegment]), longSegment],
    ["path above 1024", nestedBody(longPath), longPath.join(".")],
  ])("preserves full JSON for %s", async (_label, body, extract) => {
    usePinnedRoutes({
      "https://public.example.test/data": new Response(body, {
        headers: { "content-type": "application/json" },
      }),
    });
    const result = await runFetch({
      url: "https://public.example.test/data",
      extract,
    });
    expect(result.success).toBe(true);
    expect(result.text).toBe(body);
  });

  it.each([
    ["application/json", '{"error": unclosed json string'],
    ["text/plain", "{ plain text starting with curly brace"],
  ])(
    "preserves malformed JSON-like %s as raw text",
    async (contentType, text) => {
      usePinnedRoutes({
        "https://public.example.test/malformed": new Response(text, {
          headers: { "content-type": contentType },
        }),
      });
      const result = await runFetch({
        url: "https://public.example.test/malformed",
      });
      expect(result.success).toBe(true);
      expect(result.text).toBe(text);
    },
  );
});

describe("coding-tools WEB_FETCH progressive pages", () => {
  const PAGE = DEFAULT_WEB_FETCH_PAGE_CHARS;
  const sha256 = (text: string) =>
    createHash("sha256").update(text).digest("hex");

  /** Serves a fresh Response per request and counts dispatches. */
  function serveBodies(routes: Record<string, () => Response>): {
    dispatched: () => number;
  } {
    let count = 0;
    __setWebHttpLookupFnForTests(async () => [
      { address: PUBLIC_IP, family: 4 },
    ]);
    __setWebHttpPinnedFetchImplForTests(async ({ url }) => {
      const route = routes[url.toString()];
      if (!route) throw new Error(`unhandled URL ${url.toString()}`);
      count += 1;
      return route();
    });
    return { dispatched: () => count };
  }

  function readViewOf(result: ActionResult): ReadView {
    const view = (result.data as { readView?: unknown } | undefined)?.readView;
    if (!isReadView(view)) {
      throw new Error(`no valid readView in ${JSON.stringify(result.data)}`);
    }
    return view;
  }

  /** The page is the tail of the text after its header and optional outline. */
  function pageOf(result: ActionResult): string {
    const { start, end } = readViewOf(result).slice.range;
    return (result.text ?? "").slice(
      (result.text ?? "").length - (end - start),
    );
  }

  // Shaped like the live GitHub releases payload: the answer fields come
  // first, then hundreds of asset records with nested uploader objects.
  const release = [
    {
      url: "https://api.github.com/repos/o/r/releases/1",
      tag_name: "v1.2.3",
      name: "Release 1.2.3",
      prerelease: false,
      published_at: "2026-09-26T00:11:52Z",
      assets: Array.from({ length: 600 }, (_, id) => ({
        id,
        name: `asset-${id}.png`,
        uploader: { login: "someone", id: 1, type: "User" },
      })),
      body: "release notes",
    },
  ];
  const releaseJson = JSON.stringify(release);
  const releaseUrl = "https://api.example.test/releases?per_page=1";
  const jsonResponse = () =>
    new Response(releaseJson, {
      headers: { "content-type": "application/json; charset=utf-8" },
    });

  it("returns a bounded first page that names the omitted range, the continuation call and an extract outline", async () => {
    serveBodies({ [releaseUrl]: jsonResponse });
    expect(releaseJson.length).toBeGreaterThan(PAGE * 2);

    const result = await runFetch({ url: releaseUrl });

    expect(result.success).toBe(true);
    const text = result.text ?? "";
    expect(text.length).toBeLessThan(PAGE + 4_000);
    expect(text).toMatch(
      new RegExp(
        `^\\[WEB_FETCH partial body: characters 0-${PAGE} of ${releaseJson.length} \\(json\\)\\. The remaining ${releaseJson.length - PAGE} characters are not shown here`,
      ),
    );
    expect(text).toContain(
      `WEB_FETCH ${JSON.stringify({ url: releaseUrl, offset: PAGE, expectedRevision: sha256(releaseJson) })}`,
    );
    expect(text).toContain("0.tag_name: string(6 chars)");
    expect(text).toContain("0.assets: array(600)");
    expect(text).toContain("0.body: string(13 chars)");
    expect(pageOf(result)).toBe(releaseJson.slice(0, PAGE));
    const view = readViewOf(result);
    expect(view.reference).toMatchObject({
      kind: "tool-result",
      revision: sha256(releaseJson),
    });
    expect(view.slice).toMatchObject({
      range: {
        unit: "fragment",
        start: 0,
        end: PAGE,
        total: releaseJson.length,
      },
      completeness: "partial-recoverable",
      nextOffset: PAGE,
      sourceSha256: sha256(releaseJson),
    });
    expect(result.data).toMatchObject({
      kind: "json",
      truncated: true,
      status: 200,
    });
  });

  it("continues page by page to the exact original body without refetching", async () => {
    const server = serveBodies({ [releaseUrl]: jsonResponse });
    const pages: string[] = [];
    let result = await runFetch({ url: releaseUrl });
    for (let guard = 0; guard < 20; guard++) {
      expect(result.success, result.text).toBe(true);
      pages.push(pageOf(result));
      const view = readViewOf(result);
      if (!view.slice.hasMore) break;
      result = await runFetch({
        url: releaseUrl,
        offset: view.slice.nextOffset,
        expectedRevision: view.reference.revision,
      });
    }

    expect(pages.join("")).toBe(releaseJson);
    expect(pages.length).toBe(Math.ceil(releaseJson.length / PAGE));
    expect(server.dispatched()).toBe(1);
    expect(readViewOf(result).slice.completeness).toBe("complete");
    expect(result.data).toMatchObject({ truncated: false });
    const lastStart = readViewOf(result).slice.range.start;
    expect(result.text).toMatch(
      new RegExp(
        `^\\[WEB_FETCH partial body: characters ${lastStart}-${releaseJson.length} of ${releaseJson.length} \\(json\\); final page\\. Characters 0-${lastStart} are on the earlier pages of this revision\\.\\]`,
      ),
    );
  });

  it("serves a continuation from a refetch only when the body still hashes to the revision", async () => {
    let body = releaseJson;
    const server = serveBodies({
      [releaseUrl]: () =>
        new Response(body, {
          headers: { "content-type": "application/json" },
        }),
    });
    const first = await runFetch({ url: releaseUrl });
    const revision = readViewOf(first).reference.revision;

    __resetWebFetchContinuationsForTests();
    const verified = await runFetch({
      url: releaseUrl,
      offset: PAGE,
      expectedRevision: revision,
    });
    expect(verified.success).toBe(true);
    expect(pageOf(verified)).toBe(releaseJson.slice(PAGE, PAGE * 2));
    expect(server.dispatched()).toBe(2);

    __resetWebFetchContinuationsForTests();
    body = JSON.stringify([{ ...release[0], tag_name: "v9.9.9" }]);
    const changed = await runFetch({
      url: releaseUrl,
      offset: PAGE,
      expectedRevision: revision,
    });
    expect(changed.success).toBe(false);
    expect(changed.text).toContain("stale_read");
    expect(changed.text).toContain("fetch again without offset");
    expect(changed.text).not.toContain("v9.9.9");
  });

  it("requires the revision for a nonzero offset before sending any request", async () => {
    const server = serveBodies({ [releaseUrl]: jsonResponse });
    const missing = await runFetch({ url: releaseUrl, offset: PAGE });
    expect(missing.success).toBe(false);
    expect(missing.text).toContain("expectedRevision is required");
    const malformed = await runFetch({
      url: releaseUrl,
      offset: PAGE,
      expectedRevision: "abc",
    });
    expect(malformed.success).toBe(false);
    expect(malformed.text).toContain("invalid_param");
    const negative = await runFetch({ url: releaseUrl, offset: -1 });
    expect(negative.success).toBe(false);
    expect(server.dispatched()).toBe(0);
  });

  it("rejects an offset at or beyond the end of the body", async () => {
    serveBodies({ [releaseUrl]: jsonResponse });
    const first = await runFetch({ url: releaseUrl });
    const result = await runFetch({
      url: releaseUrl,
      offset: releaseJson.length,
      expectedRevision: readViewOf(first).reference.revision,
    });
    expect(result.success).toBe(false);
    expect(result.text).toContain(
      `offset ${releaseJson.length} is at or beyond the end`,
    );
  });

  it("keeps a body that fits one page complete and unannotated", async () => {
    const text = "x".repeat(PAGE);
    serveBodies({
      "https://public.example.test/fits": () =>
        new Response(text, { headers: { "content-type": "text/plain" } }),
    });
    const result = await runFetch({
      url: "https://public.example.test/fits",
    });
    expect(result.success).toBe(true);
    expect(result.text).toBe(text);
    expect(result.data).not.toHaveProperty("readView");
  });

  it("ends prose pages on a line and never splits a surrogate pair", async () => {
    const lines = Array.from(
      { length: 900 },
      (_, index) => `line ${index} ${"word ".repeat(6)}`,
    ).join("\n");
    const surrogate = `${"a".repeat(PAGE - 1)}🦊${"b".repeat(PAGE)}`;
    serveBodies({
      "https://public.example.test/lines": () =>
        new Response(lines, { headers: { "content-type": "text/plain" } }),
      "https://public.example.test/fox": () =>
        new Response(surrogate, { headers: { "content-type": "text/plain" } }),
    });

    const prose = await runFetch({ url: "https://public.example.test/lines" });
    const prosePage = pageOf(prose);
    expect(prosePage.endsWith("\n")).toBe(true);
    expect(prosePage.length).toBeLessThanOrEqual(PAGE);
    expect(prosePage.length).toBeGreaterThan(PAGE * 0.75);
    expect(lines.startsWith(prosePage)).toBe(true);

    const pages: string[] = [];
    let result = await runFetch({ url: "https://public.example.test/fox" });
    for (let guard = 0; guard < 5; guard++) {
      const page = pageOf(result);
      expect(page.isWellFormed()).toBe(true);
      pages.push(page);
      const view = readViewOf(result);
      if (!view.slice.hasMore) break;
      result = await runFetch({
        url: "https://public.example.test/fox",
        offset: view.slice.nextOffset,
        expectedRevision: view.reference.revision,
      });
    }
    expect(pages[0]).toBe("a".repeat(PAGE - 1));
    expect(pages.join("")).toBe(surrogate);
  });

  it("honors a valid ELIZA_WEB_FETCH_PAGE_CHARS and ignores an invalid one", async () => {
    const text = "y".repeat(5_000);
    serveBodies({
      "https://public.example.test/small-page": () =>
        new Response(text, { headers: { "content-type": "text/plain" } }),
    });
    vi.stubEnv("ELIZA_WEB_FETCH_PAGE_CHARS", "2000");
    const paged = await runFetch({
      url: "https://public.example.test/small-page",
    });
    expect(readViewOf(paged).slice.range).toMatchObject({
      start: 0,
      end: 2_000,
      total: 5_000,
    });

    vi.stubEnv("ELIZA_WEB_FETCH_PAGE_CHARS", "12abc");
    const fallback = await runFetch({
      url: "https://public.example.test/small-page",
    });
    expect(fallback.text).toBe(text);
  });

  /** The `path: type` lines of a first page's JSON outline, root excluded. */
  function outlinePaths(result: ActionResult): Map<string, string> {
    const text = result.text ?? "";
    const start = text.indexOf("\nJSON outline (");
    if (start === -1) throw new Error(`no JSON outline in ${text}`);
    const lines = text
      .slice(start + 1, text.indexOf("\n\n", start))
      .split("\n");
    const paths = new Map<string, string>();
    for (const line of lines.slice(2)) {
      if (line.startsWith("(")) continue;
      const split = line.lastIndexOf(": ");
      paths.set(line.slice(0, split), line.slice(split + 2));
    }
    return paths;
  }

  it("lists quoted outline paths that extract resolves exactly as written", async () => {
    const reactions = {
      "+1": 3,
      "a.b": "dotted",
      'say "hi"': "quoted",
      "back\\slash": "escaped",
    };
    const issue = JSON.stringify([
      { title: "issue", reactions, events: release[0]?.assets },
    ]);
    const issueUrl = "https://api.example.test/issues";
    serveBodies({
      [issueUrl]: () =>
        new Response(issue, {
          headers: { "content-type": "application/json" },
        }),
    });
    const first = await runFetch({ url: issueUrl });
    const paths = outlinePaths(first);
    expect([...paths]).toEqual(
      expect.arrayContaining([
        ['0.reactions."+1"', "number"],
        ['0.reactions."a.b"', "string(6 chars)"],
        ['0.reactions."say \\"hi\\""', "string(6 chars)"],
        ['0.reactions."back\\\\slash"', "string(7 chars)"],
      ]),
    );

    for (const [key, value] of Object.entries(reactions)) {
      const path = `0.reactions.${JSON.stringify(key)}`;
      const field = await runFetch({ url: issueUrl, extract: path });
      expect(field.text, path).toBe(JSON.stringify(value));
      expect(field.data, path).toMatchObject({ extract_resolved: true });
    }
    for (const path of paths.keys()) {
      const field = await runFetch({ url: issueUrl, extract: path });
      expect(field.data, path).toMatchObject({ extract_resolved: true });
    }
  });

  it("gives a paged extract's outline full paths from the response root and continues the same extract", async () => {
    const server = serveBodies({ [releaseUrl]: jsonResponse });
    const assets = JSON.stringify(release[0]?.assets);
    expect(assets.length).toBeGreaterThan(PAGE);

    const first = await runFetch({ url: releaseUrl, extract: "$[0].assets" });
    expect(first.success).toBe(true);
    expect(first.data).toMatchObject({
      extract_resolved: true,
      truncated: true,
    });
    expect(first.text).toContain(
      "This body is the JSON value at extract path 0.assets.",
    );
    expect(first.text).not.toContain("(root):");
    const paths = outlinePaths(first);
    expect(paths.get("0.assets.0")).toBe("object(3 keys)");
    expect(paths.get("0.assets.0.uploader.login")).toBe("string(7 chars)");
    expect(pageOf(first)).toBe(assets.slice(0, PAGE));

    const login = await runFetch({
      url: releaseUrl,
      extract: "0.assets.0.uploader.login",
    });
    expect(login.text).toBe('"someone"');
    expect(login.data).toMatchObject({ extract_resolved: true });

    const nextCall = /Read the next page with WEB_FETCH (\{.*?\})\./.exec(
      first.text ?? "",
    )?.[1];
    expect(nextCall).toBeDefined();
    const before = server.dispatched();
    const second = await runFetch(JSON.parse(nextCall ?? "{}"));
    expect(second.success, second.text).toBe(true);
    expect(pageOf(second)).toBe(assets.slice(PAGE, PAGE * 2));
    expect(server.dispatched()).toBe(before);
  });

  it("serves a fresh page 0 at the new revision when offset 0 names a stale revision", async () => {
    let body = releaseJson;
    const server = serveBodies({
      [releaseUrl]: () =>
        new Response(body, { headers: { "content-type": "application/json" } }),
    });
    const stale = readViewOf(await runFetch({ url: releaseUrl })).reference
      .revision;
    if (!stale) throw new Error("first page carried no revision");

    __resetWebFetchContinuationsForTests();
    body = JSON.stringify([{ ...release[0], tag_name: "v9.9.9" }]);
    const fresh = await runFetch({
      url: releaseUrl,
      offset: 0,
      expectedRevision: stale,
    });
    expect(fresh.success, fresh.text).toBe(true);
    expect(readViewOf(fresh).reference.revision).toBe(sha256(body));
    expect(pageOf(fresh)).toBe(body.slice(0, PAGE));
    expect(fresh.text).toContain(
      `The body changed since revision ${stale.slice(0, 12)}`,
    );
    expect(fresh.data).toMatchObject({ superseded_revision: stale });
    expect(server.dispatched()).toBe(2);

    __resetWebFetchContinuationsForTests();
    body = '{"tag_name":"v10"}';
    const small = await runFetch({
      url: releaseUrl,
      offset: 0,
      expectedRevision: stale,
    });
    expect(small.success, small.text).toBe(true);
    expect(small.text).toBe(body);
    expect(small.data).toMatchObject({
      truncated: false,
      superseded_revision: stale,
    });
  });

  it("keeps the 8 most recently used paged bodies and refetches an evicted one", async () => {
    const urls = Array.from(
      { length: 9 },
      (_, index) => `https://api.example.test/page-${index}`,
    );
    const server = serveBodies(
      Object.fromEntries(
        urls.map((url, index) => [
          url,
          () =>
            new Response(`${index}`.repeat(PAGE * 2), {
              headers: { "content-type": "text/plain" },
            }),
        ]),
      ),
    );
    const revisions: string[] = [];
    const firstPage = async (url: string) => {
      const view = readViewOf(await runFetch({ url }));
      revisions[urls.indexOf(url)] = view.reference.revision ?? "";
    };
    const continueFrom = async (index: number) => {
      const before = server.dispatched();
      const result = await runFetch({
        url: urls[index] ?? "",
        offset: PAGE,
        expectedRevision: revisions[index],
      });
      expect(result.success, result.text).toBe(true);
      expect(pageOf(result)).toBe(`${index}`.repeat(PAGE));
      return server.dispatched() - before;
    };

    for (const url of urls.slice(0, 8)) await firstPage(url);
    expect(await continueFrom(0)).toBe(0);
    await firstPage(urls[8] ?? "");
    expect(server.dispatched()).toBe(9);
    expect(await continueFrom(0)).toBe(0);
    expect(await continueFrom(8)).toBe(0);
    expect(await continueFrom(1)).toBe(1);
  });

  it("expires a retained body 15 minutes after its last use", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const startedAt = new Date("2026-10-07T12:00:00.000Z").getTime();
    vi.setSystemTime(startedAt);
    const server = serveBodies({ [releaseUrl]: jsonResponse });
    const revision = readViewOf(await runFetch({ url: releaseUrl })).reference
      .revision;
    const next = () =>
      runFetch({ url: releaseUrl, offset: PAGE, expectedRevision: revision });

    vi.setSystemTime(startedAt + 15 * 60_000 - 1);
    expect((await next()).success).toBe(true);
    expect(server.dispatched()).toBe(1);
    vi.setSystemTime(startedAt + 20 * 60_000);
    expect((await next()).success).toBe(true);
    expect(server.dispatched()).toBe(1);

    vi.setSystemTime(startedAt + 35 * 60_000);
    const refetched = await next();
    expect(refetched.success).toBe(true);
    expect(pageOf(refetched)).toBe(releaseJson.slice(PAGE, PAGE * 2));
    expect(server.dispatched()).toBe(2);
  });

  it("serves a retained body only to the room that fetched it", async () => {
    const server = serveBodies({ [releaseUrl]: jsonResponse });
    const revision = readViewOf(await runFetch({ url: releaseUrl }, "room-a"))
      .reference.revision;
    const next = { url: releaseUrl, offset: PAGE, expectedRevision: revision };

    expect((await runFetch(next, "room-a")).success).toBe(true);
    expect(server.dispatched()).toBe(1);
    const other = await runFetch(next, "room-b");
    expect(other.success).toBe(true);
    expect(pageOf(other)).toBe(releaseJson.slice(PAGE, PAGE * 2));
    expect(server.dispatched()).toBe(2);
  });

  /** A releases page shaped like api.github.com's: each release carries up
   * to 1,000 asset records of ~1.5 KB, so one release is ~1.5 MB. */
  function githubReleases(count: number): Record<string, unknown>[] {
    return Array.from({ length: count }, (_, index) => ({
      tag_name: `v${count - index}.0.0`,
      name: `Release ${count - index}`,
      html_url: `https://github.com/o/r/releases/tag/v${count - index}.0.0`,
      prerelease: index % 2 === 1,
      draft: false,
      published_at: `2026-09-${String(26 - index).padStart(2, "0")}T00:00:00Z`,
      assets: Array.from({ length: 1_000 }, (_, id) => ({
        id,
        name: `evidence-${id}.png`,
        browser_download_url: `https://github.com/o/r/releases/download/v${index}/${"e".repeat(1_400)}-${id}.png`,
      })),
    }));
  }

  it("parses a JSON body past 256 KB whole and answers a comma list of fields from it", async () => {
    // Live: /releases/latest is 1,499,694 bytes and failed as an io_error at
    // the old 262,144-byte ceiling for every content type.
    const [latest] = githubReleases(1);
    const latestJson = JSON.stringify(latest);
    expect(latestJson.length).toBeGreaterThan(1_400_000);
    const latestUrl = "https://api.example.test/releases/latest";
    serveBodies({
      [latestUrl]: () =>
        new Response(latestJson, {
          headers: { "content-type": "application/json; charset=utf-8" },
        }),
    });

    const result = await runFetch({
      url: latestUrl,
      extract: "tag_name, name, published_at, html_url, prerelease, draft",
    });

    expect(result.success, result.text).toBe(true);
    expect(JSON.parse(result.text ?? "")).toEqual({
      tag_name: "v1.0.0",
      name: "Release 1",
      published_at: "2026-09-26T00:00:00Z",
      html_url: "https://github.com/o/r/releases/tag/v1.0.0",
      prerelease: false,
      draft: false,
    });
    expect(result.data).toMatchObject({
      kind: "json",
      truncated: false,
      extract_resolved: true,
    });
    expect(result.data).not.toHaveProperty("response_truncated");
    expect(result.data).not.toHaveProperty("extract_unresolved");
  });

  it("maps * over a multi-megabyte releases page so one small call answers for every item", async () => {
    const releases = githubReleases(4);
    const body = JSON.stringify(releases);
    expect(body.length).toBeGreaterThan(5_000_000);
    const listUrl = "https://api.example.test/releases?per_page=4";
    serveBodies({
      [listUrl]: () =>
        new Response(body, {
          headers: { "content-type": "application/json" },
        }),
    });

    const result = await runFetch({
      url: listUrl,
      extract: "*.tag_name, *.prerelease",
    });

    expect(result.success, result.text).toBe(true);
    expect(JSON.parse(result.text ?? "")).toEqual({
      "*.tag_name": ["v4.0.0", "v3.0.0", "v2.0.0", "v1.0.0"],
      "*.prerelease": [false, true, false, true],
    });
    expect(result.data).toMatchObject({ extract_resolved: true });
  });

  it("cuts a JSON body past the 8 MiB ceiling to a first window and says how to narrow the request", async () => {
    const body = JSON.stringify(githubReleases(6));
    expect(body.length).toBeGreaterThan(8 * 1024 * 1024);
    const listUrl = "https://api.example.test/releases?per_page=6";
    serveBodies({
      [listUrl]: () =>
        new Response(body, {
          headers: { "content-type": "application/json" },
        }),
    });

    const result = await runFetch({
      url: listUrl,
      extract: "*.tag_name",
    });

    expect(result.success, result.text).toBe(true);
    expect(result.text).toContain(
      "The response body (size not declared) is larger than the 8388608-byte read ceiling for JSON: reading stopped at 8388608 bytes and only its first 262144 characters were kept for paging; nothing after them was read. A JSON body is parsed only when read whole, so this one was not parsed and extract did not apply. To get the rest, narrow the request: a more specific URL, a single-item endpoint, or fewer items per page (per_page/limit).",
    );
    expect(pageOf(result)).toBe(body.slice(0, PAGE));
    expect(result.data).toMatchObject({
      kind: "text",
      truncated: true,
      response_truncated: true,
      bytes_read: 8 * 1024 * 1024,
      byte_ceiling: 8 * 1024 * 1024,
      extract_resolved: false,
      extract_note: expect.stringContaining("did not apply"),
    });
    expect(readViewOf(result).slice.range).not.toHaveProperty("total");
  });

  it("pages a cut window to its last page and marks that page as source loss, not complete", async () => {
    const server = serveBodies({
      "https://public.example.test/cut.txt": () =>
        new Response("z".repeat(400_000), {
          headers: { "content-type": "text/plain" },
        }),
    });
    const pages: string[] = [];
    let result = await runFetch({ url: "https://public.example.test/cut.txt" });
    for (let guard = 0; guard < 30; guard++) {
      expect(result.success, result.text).toBe(true);
      pages.push(pageOf(result));
      const view = readViewOf(result);
      if (!view.slice.hasMore) break;
      result = await runFetch({
        url: "https://public.example.test/cut.txt",
        offset: view.slice.nextOffset,
        expectedRevision: view.reference.revision,
      });
    }

    expect(pages.join("")).toBe("z".repeat(262_144));
    expect(server.dispatched()).toBe(1);
    expect(readViewOf(result).slice).toMatchObject({
      completeness: "partial-source-loss",
      hasMore: false,
      reason: "response body cut at the 262144-byte read ceiling",
    });
    expect(result.text).toMatch(
      /^\[WEB_FETCH partial body: characters \d+-262144 of 262144 \(text\); last page that was read\./,
    );
    expect(result.text).not.toContain("complete");
    expect(result.data).toMatchObject({
      truncated: false,
      response_truncated: true,
    });
  });

  it("pages a * extract without a root outline and continues the same extract from the kept copy", async () => {
    const server = serveBodies({ [releaseUrl]: jsonResponse });
    const names = JSON.stringify(
      release.map((item) => item.assets.map((asset) => asset.uploader)),
    );
    expect(names.length).toBeGreaterThan(PAGE);

    const first = await runFetch({
      url: releaseUrl,
      extract: "*.assets.*.uploader",
    });
    expect(first.success, first.text).toBe(true);
    expect(pageOf(first)).toBe(names.slice(0, PAGE));
    expect(first.text).not.toContain("JSON outline");
    expect(first.text).toContain(
      'This body is what extract "*.assets.*.uploader" built',
    );
    expect(first.data).toMatchObject({ extract_resolved: true });

    const view = readViewOf(first);
    const second = await runFetch({
      url: releaseUrl,
      extract: "*.assets.*.uploader",
      offset: view.slice.nextOffset,
      expectedRevision: view.reference.revision,
    });
    expect(second.success, second.text).toBe(true);
    expect(pageOf(second)).toBe(names.slice(PAGE, PAGE * 2));
    expect(server.dispatched()).toBe(1);
  });

  it("holds retained bodies to two JSON ceilings of characters, evicting the oldest first", async () => {
    const big = (fill: string) => JSON.stringify(fill.repeat(6_000_000));
    const urls = ["a", "b", "c"].map(
      (fill) => `https://api.example.test/big-${fill}`,
    );
    const server = serveBodies(
      Object.fromEntries(
        urls.map((url, index) => [
          url,
          () =>
            new Response(big("abc"[index] ?? ""), {
              headers: { "content-type": "application/json" },
            }),
        ]),
      ),
    );
    const revisions: string[] = [];
    for (const url of urls) {
      const view = readViewOf(await runFetch({ url }));
      revisions.push(view.reference.revision ?? "");
    }
    expect(server.dispatched()).toBe(3);
    const continueFrom = async (index: number) => {
      const before = server.dispatched();
      const result = await runFetch({
        url: urls[index] ?? "",
        offset: PAGE,
        expectedRevision: revisions[index],
      });
      expect(result.success, result.text).toBe(true);
      return server.dispatched() - before;
    };
    expect(await continueFrom(2)).toBe(0);
    expect(await continueFrom(1)).toBe(0);
    expect(await continueFrom(0)).toBe(1);
  });
});

describe("coding-tools WEB_FETCH extract addressing", () => {
  const weather = JSON.stringify({
    current_condition: [{ temp_C: "5", weatherDesc: [{ value: "Sunny" }] }],
    weather: [{ date: "2026-10-07" }],
  });

  it.each([
    ['"a.b".c', { "a.b": { c: 1 }, a: { b: { c: 2 } } }, "1"],
    ['"say \\"hi\\""', { 'say "hi"': "quoted" }, '"quoted"'],
    ['"q"', { '"q"': "literal quotes" }, '"literal quotes"'],
    ['"q"', { '"q"': "literal quotes", q: "outline key" }, '"outline key"'],
    ['"a"b"', { '"a"b"': 4 }, "4"],
  ])("resolves the quoted-segment path %s", async (extract, json, expected) => {
    usePinnedRoutes({
      "https://public.example.test/quoted": new Response(JSON.stringify(json), {
        headers: { "content-type": "application/json" },
      }),
    });
    const result = await runFetch({
      url: "https://public.example.test/quoted",
      extract,
    });
    expect(result.text).toBe(expected);
    expect(result.data).toMatchObject({ extract_resolved: true });
  });

  it.each([
    ["current_condition[0].temp_C", '"5"'],
    ["$.current_condition[0].weatherDesc[0].value", '"Sunny"'],
    ["current_condition.0.temp_C", '"5"'],
  ])("resolves %s", async (extract, expected) => {
    usePinnedRoutes({
      "https://public.example.test/weather": new Response(weather, {
        headers: { "content-type": "application/json" },
      }),
    });
    const result = await runFetch({
      url: "https://public.example.test/weather",
      extract,
    });
    expect(result.success).toBe(true);
    expect(result.text).toBe(expected);
    expect(result.data).toMatchObject({ extract_resolved: true });
  });

  const releases = JSON.stringify([
    {
      tag_name: "v2",
      prerelease: false,
      assets: [{ name: "a" }, { name: "b" }],
    },
    { tag_name: "v2-beta", prerelease: true, assets: [], body: "notes" },
    { tag_name: "v1", prerelease: false, assets: [{ name: "c" }] },
  ]);

  async function fetchJson(json: string, extract: string) {
    usePinnedRoutes({
      "https://public.example.test/json": new Response(json, {
        headers: { "content-type": "application/json" },
      }),
    });
    return runFetch({ url: "https://public.example.test/json", extract });
  }

  it.each([
    ["*.tag_name", releases, ["v2", "v2-beta", "v1"]],
    ["$[*].tag_name", releases, ["v2", "v2-beta", "v1"]],
    ["*.assets.*.name", releases, [["a", "b"], [], ["c"]]],
    ["*.body", releases, [null, "notes", null]],
    [
      "rates.*.value",
      JSON.stringify({ rates: { usd: { value: 1 }, eur: { value: 0.9 } } }),
      { usd: 1, eur: 0.9 },
    ],
    ['"*"', JSON.stringify({ "*": "star key", a: 2 }), "star key"],
  ])("maps the * path %s", async (extract, json, expected) => {
    const result = await fetchJson(json, extract);
    expect(result.success, result.text).toBe(true);
    expect(JSON.parse(result.text ?? "")).toEqual(expected);
    expect(result.data).toMatchObject({ extract_resolved: true });
  });

  it.each([
    [
      "*.tag_name, *.prerelease",
      releases,
      {
        "*.tag_name": ["v2", "v2-beta", "v1"],
        "*.prerelease": [false, true, false],
      },
    ],
    [
      'name, "a,b", 0',
      JSON.stringify({ name: "n", "a,b": 1, "0": "zero" }),
      { name: "n", '"a,b"': 1, "0": "zero" },
    ],
    ["x, y", JSON.stringify({ "x, y": "one key", x: 1, y: 2 }), "one key"],
    ["tag_name,", JSON.stringify({ tag_name: "v2" }), "v2"],
  ])("answers the path list %s", async (extract, json, expected) => {
    const result = await fetchJson(json, extract);
    expect(result.success, result.text).toBe(true);
    expect(JSON.parse(result.text ?? "")).toEqual(expected);
    expect(result.data).toMatchObject({ extract_resolved: true });
  });

  it("reports each path of a list that misses and keeps the paths that resolved", async () => {
    const result = await fetchJson(
      JSON.stringify({ tag_name: "v2", draft: false }),
      "tag_name, nme, draft",
    );
    expect(JSON.parse(result.text ?? "")).toEqual({
      tag_name: "v2",
      draft: false,
    });
    expect(result.data).toMatchObject({
      extract_resolved: false,
      extract_note: expect.stringContaining(
        "the body holds only the paths that did",
      ),
      extract_unresolved: {
        nme: 'the response root is object(2 keys) with no "nme"',
      },
    });
  });

  it("names * for a field asked of an array and never passes the whole array off as the fields", async () => {
    const list = await fetchJson(releases, "tag_name, name");
    expect(list.text).toBe(releases);
    expect(list.data).toMatchObject({
      extract_resolved: false,
      extract_note: expect.stringContaining("did not resolve"),
      extract_unresolved: {
        tag_name:
          'the response root is array(3) with no "tag_name"; *.tag_name reads it from every item',
        name: 'the response root is array(3) with no "name"; *.name reads it from every item',
      },
    });

    const single = await fetchJson(releases, "assets.name");
    expect(single.data).toMatchObject({
      extract_resolved: false,
      extract_unresolved: {
        "assets.name":
          'the response root is array(3) with no "assets"; *.assets.name reads it from every item',
      },
    });

    const none = await fetchJson(releases, "*.nope");
    expect(none.data).toMatchObject({
      extract_resolved: false,
      extract_unresolved: {
        "*.nope": '* is object(3 keys) with no "nope"',
      },
    });

    const index = await fetchJson(releases, "7.tag_name");
    expect(index.data).toMatchObject({
      extract_unresolved: {
        "7.tag_name": "the response root is array(3) with no index 7",
      },
    });
  });

  it("holds a path list to the extract result ceiling instead of multiplying the body", async () => {
    const json = JSON.stringify({ big: "b".repeat(3_000_000) });
    const result = await fetchJson(json, 'big, $.big, "big"');
    expect(result.success, result.text).toBe(true);
    expect(result.data).toMatchObject({
      extract_resolved: false,
      extract_unresolved: {
        '"big"': expect.stringContaining("not included"),
      },
    });
    const view = (result.data as { readView: ReadView }).readView;
    expect(view.slice.range.total).toBe(
      JSON.stringify({ big: "", "$.big": "" }).length + 6_000_000,
    );
  });

  it("reads the first 32 paths of a list and reports the rest as one entry, so index enumeration stays small", async () => {
    const items = JSON.stringify(
      Array.from({ length: 15 }, (_, index) => ({ name: `n${index}` })),
    );
    const extract = Array.from(
      { length: 3000 },
      (_, index) => `${index}.name`,
    ).join(", ");
    const result = await fetchJson(items, extract);
    expect(result.success, result.text).toBe(true);
    expect(JSON.parse(result.text ?? "")).toMatchObject({
      "0.name": "n0",
      "14.name": "n14",
    });
    const unresolved = (
      result.data as { extract_unresolved: Record<string, string> }
    ).extract_unresolved;
    expect(Object.keys(unresolved)).toHaveLength(32 - 15 + 1);
    expect(unresolved["15.name"]).toBe(
      "the response root is array(15) with no index 15",
    );
    expect(unresolved["(2968 more paths)"]).toContain(
      "* reads a field from every item in one path (*.name)",
    );
    expect(JSON.stringify(result.data).length).toBeLessThan(8_000);
  });

  it("parses a text/plain body as JSON when extract asks for a path", async () => {
    usePinnedRoutes({
      "https://public.example.test/raw.json": new Response(
        JSON.stringify({ version: "2.0.3" }),
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      ),
    });
    const result = await runFetch({
      url: "https://public.example.test/raw.json",
      extract: "version",
    });
    expect(result.text).toBe('"2.0.3"');
    expect(result.data).toMatchObject({ kind: "json", extract_resolved: true });
  });

  it("says so when an extract path does not resolve", async () => {
    usePinnedRoutes({
      "https://public.example.test/weather": new Response(weather, {
        headers: { "content-type": "application/json" },
      }),
    });
    const result = await runFetch({
      url: "https://public.example.test/weather",
      extract: "current_condition[3]",
    });
    expect(result.success).toBe(true);
    expect(result.text).toBe(weather);
    expect(result.data).toMatchObject({
      extract_resolved: false,
      extract_note: expect.stringContaining("did not resolve"),
    });
  });
});
