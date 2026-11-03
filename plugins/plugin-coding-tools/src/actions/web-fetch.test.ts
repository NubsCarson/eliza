/**
 * Canonical Node WEB_FETCH regressions use the genuine Core SSRF guard with
 * only DNS and HTTP boundaries injected. Cancellation must reach the pinned
 * transport and streamed body; HTML numeric references keep WHATWG decoding.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PAGE_CHARS } from "../lib/text-boundary.js";
import {
  __resetWebHttpTestOverrides,
  __setWebHttpFetchImplForTests,
  __setWebHttpLookupFnForTests,
  __setWebHttpPinnedFetchImplForTests,
} from "../lib/web-http.js";
import { htmlToReadableText, webFetchAction } from "./web-fetch.ts";

afterEach(() => __resetWebHttpTestOverrides());
async function runFetch(parameters: Record<string, unknown>) {
  if (!webFetchAction.handler)
    throw new Error("Missing canonical fetch handler");
  return webFetchAction.handler({} as never, {} as never, undefined, {
    parameters,
  } as never);
}

function serveBody(body: () => string, contentType: string) {
  __setWebHttpLookupFnForTests(async () => [
    { address: "93.184.216.34", family: 4 },
  ]);
  __setWebHttpPinnedFetchImplForTests(
    async () =>
      new Response(body(), { headers: { "content-type": contentType } }),
  );
}

describe("htmlToReadableText numeric entities", () => {
  it("decodes C1 numeric references through windows-1252", () => {
    expect(htmlToReadableText("<p>&#128; &#150; &#153; &#x99;</p>")).toBe(
      "€ – ™ ™",
    );
  });

  it("leaves the unassigned C1 slots and &#0; as written", () => {
    expect(
      htmlToReadableText("<p>&#129; &#141; &#143; &#144; &#157; &#0;</p>"),
    ).toBe("&#129; &#141; &#143; &#144; &#157; &#0;");
  });

  it("decodes hex references with an uppercase X marker", () => {
    expect(htmlToReadableText("<p>&#X27; &#X2019; &#X1F600; &#X80;</p>")).toBe(
      "' ’ 😀 €",
    );
  });

  it("keeps astral, surrogate, and ordinary references unchanged in behavior", () => {
    expect(htmlToReadableText("<p>&#128512; &#55296; &#8217; &amp;</p>")).toBe(
      "😀 &#55296; ’ &",
    );
  });
});

it("Node rejects ambiguous Wttr JSON names before HTTP", async () => {
  const fetch = vi.fn();
  __setWebHttpFetchImplForTests(fetch);
  for (const location of ["Tokyo", "91,139", "35,-181"]) {
    const result = await runFetch({
      url: `https://wttr.in/${location}?format=j1`,
    });
    expect(result?.success).toBe(false);
    expect(result?.text).toContain("coordinates");
  }
  expect(fetch).not.toHaveBeenCalled();
});

it("Node extracts explicitly requested text/plain JSON and preserves actual MIME", async () => {
  serveBody(
    () =>
      '{"current_condition":[{"temp_C":"22"}],"nearest_area":[{"name":"Tokyo"}]}',
    "text/plain; charset=utf-8",
  );
  const result = await runFetch({
    url: "https://wttr.in/35.6895,139.6917?format=j1",
    extract: "current_condition",
  });
  expect(result?.success).toBe(true);
  expect(result?.text).toBe('[{"temp_C":"22"}]');
  expect(result?.data).toMatchObject({
    kind: "json",
    content_type: "text/plain; charset=utf-8",
  });
});

it("Node JSON extraction supports bounded array indexes and refuses unsafe paths", async () => {
  const body =
    '{"current_condition":[{"temp_C":"24"}],"nested":[[{"value":7}]],"__proto__":{"secret":1}}';
  serveBody(() => body, "application/json");
  for (const [extract, expected] of [
    ["current_condition[0].temp_C", '"24"'],
    ["nested[0][0].value", "7"],
    ["current_condition.0.temp_C", '"24"'],
    ...[
      "current_condition[-1]",
      "current_condition[01]",
      "current_condition[0]oops",
      "current_condition.[0]",
      "current_condition[1]",
      "current_condition[9007199254740992]",
      "__proto__.secret",
      "constructor.name",
      "current_condition[0].constructor",
      `nested${"[0]".repeat(16)}`,
    ].map((path) => [path, body]),
  ]) {
    const result = await runFetch({
      url: "https://example.com/weather",
      extract,
    });
    expect(result?.success).toBe(true);
    expect(result?.text).toBe(expected);
  }
});

describe("WEB_FETCH extract report", () => {
  const releases = '{"releases":[{"tag":"v1"},{"tag":"v2"}],"count":2}';

  async function extractFrom(extract: string) {
    serveBody(() => releases, "application/json");
    return runFetch({ url: "https://example.com/releases", extract });
  }

  it("marks a resolved path as applied", async () => {
    const result = await extractFrom("releases[1].tag");
    expect(result?.text).toBe('"v2"');
    expect(result?.data?.extract_applied).toBe(true);
    expect(result?.data).not.toHaveProperty("extract_unresolved");
  });

  it("returns the whole body with where an unresolved path stopped", async () => {
    for (const [extract, stoppedAt] of [
      ["releases[2].tag", "releases is array(2) with no index 2"],
      ["releases[0].name", 'releases[0] is object(1 keys) with no "name"'],
      ["count.value", 'count is number with no "value"'],
      ["tags", 'the response root is object(2 keys) with no "tags"'],
    ]) {
      const result = await extractFrom(extract);
      expect(result?.text).toBe(releases);
      expect(result?.data?.extract_applied).toBe(false);
      expect(result?.data?.extract_unresolved).toBe(stoppedAt);
    }
  });
});

describe("WEB_FETCH body ceiling", () => {
  it("reads a JSON or text body past an HTML page's ceiling whole", async () => {
    const items = JSON.stringify(
      Array.from({ length: 20_000 }, (_, i) => ({ id: i, name: `n${i}` })),
    );
    expect(items.length).toBeGreaterThan(256 * 1024);
    for (const contentType of ["application/json", "text/plain"]) {
      serveBody(() => items, contentType);
      const result = await runFetch({
        url: "https://example.com/items",
        extract: "[19999].name",
      });
      expect(result?.success).toBe(true);
      expect(result?.text).toBe('"n19999"');
    }
  });

  it("keeps the page-sized ceiling for HTML", async () => {
    serveBody(
      () => `<p>${"x".repeat(256 * 1024)}</p>`,
      "text/html; charset=utf-8",
    );
    const result = await runFetch({ url: "https://example.com/page" });
    expect(result?.success).toBe(false);
    expect(result?.text).toContain("safety ceiling");
  });
});

describe("WEB_FETCH paging", () => {
  const firstPage = "x".repeat(DEFAULT_PAGE_CHARS);
  const rest = "y".repeat(500);

  async function readFirstPage(body: { current: string }) {
    serveBody(() => body.current, "text/plain");
    const first = await runFetch({ url: "https://example.com/log" });
    const next = /WEB_FETCH (\{.*?\}); it fetches the URL again/.exec(
      first?.text ?? "",
    )?.[1];
    return { first, next: JSON.parse(next ?? "null") };
  }

  it("serves one page with the continuation call, then the final page", async () => {
    const { first, next } = await readFirstPage({ current: firstPage + rest });
    expect(first?.success).toBe(true);
    expect(first?.text?.endsWith(firstPage)).toBe(true);
    expect(first?.data?.truncated).toBe(true);
    expect(next).toMatchObject({
      url: "https://example.com/log",
      offset: DEFAULT_PAGE_CHARS,
      expectedRevision: expect.any(String),
    });

    const second = await runFetch(next);
    expect(second?.success).toBe(true);
    expect(second?.text?.endsWith(`final page.]\n\n${rest}`)).toBe(true);
    expect(second?.data?.truncated).toBe(false);
  });

  it("fails a continuation as stale_read when the body changed", async () => {
    const body = { current: firstPage + rest };
    const { next } = await readFirstPage(body);
    body.current = `${firstPage}z${rest}`;

    const result = await runFetch(next);
    expect(result?.success).toBe(false);
    expect(result?.text).toContain("stale_read");
    expect(result?.data?.expected_revision).toBe(next.expectedRevision);
  });
});

it("Node decodes a body with the charset its Content-Type names", async () => {
  // [Content-Type, body bytes written as \xNN, expected text]
  const pages: Record<string, [string, string, string]> = {
    "/latin1": ["text/plain; charset=ISO-8859-1", "caf\xe9", "café"],
    "/cp1252": [
      'text/html; charset="windows-1252"',
      "<p>\x93Price\x94 \x80 5</p>",
      "“Price” € 5",
    ],
    "/sjis": ["text/plain;charset=shift_jis", "\x93\xfa\x96\x7b", "日本"],
    // An unknown label keeps the UTF-8 reading.
    "/unknown": ["text/plain; charset=x-unknown", "caf\xc3\xa9", "café"],
  };
  __setWebHttpLookupFnForTests(async () => [
    { address: "93.184.216.34", family: 4 },
  ]);
  __setWebHttpPinnedFetchImplForTests(async ({ url }) => {
    const [contentType, bytes] = pages[url.pathname];
    return new Response(
      Uint8Array.from(bytes, (char) => char.charCodeAt(0)),
      { headers: { "content-type": contentType } },
    );
  });
  for (const [path, [, , text]] of Object.entries(pages)) {
    const result = await runFetch({ url: `https://example.com${path}` });
    expect(result?.success).toBe(true);
    expect(result?.text).toBe(text);
  }
});

it("Node caller abort reaches the pinned HTTP transport before it settles", async () => {
  const caller = new AbortController();
  const reason = new Error("cancel owned Node read");
  let transportSignal: AbortSignal | null | undefined;
  let release!: () => void;
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  __setWebHttpLookupFnForTests(async () => [
    { address: "93.184.216.34", family: 4 },
  ]);
  __setWebHttpPinnedFetchImplForTests(async ({ init }) => {
    transportSignal = init.signal;
    started();
    return new Promise<Response>((resolve, reject) => {
      release = () =>
        resolve(
          new Response("released", {
            headers: { "content-type": "text/plain" },
          }),
        );
      init.signal?.addEventListener(
        "abort",
        () => reject(init.signal?.reason),
        { once: true },
      );
    });
  });
  const pending = webFetchAction.handler({} as never, {} as never, undefined, {
    parameters: { url: "https://example.com" },
    abortSignal: caller.signal,
  } as never);
  const settled = pending.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  await ready;
  try {
    caller.abort(reason);
    expect(transportSignal?.aborted).toBe(true);
  } finally {
    release();
  }
  expect(await settled).toEqual({ error: reason });
});

it("Node caller abort cancels a stalled response body and preserves its reason", async () => {
  const caller = new AbortController();
  const reason = new Error("cancel owned Node body");
  const cancel = vi.fn();
  let bodyController!: ReadableStreamDefaultController<Uint8Array>;
  let reading!: () => void;
  const ready = new Promise<void>((resolve) => {
    reading = resolve;
  });
  __setWebHttpLookupFnForTests(async () => [
    { address: "93.184.216.34", family: 4 },
  ]);
  __setWebHttpPinnedFetchImplForTests(
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            bodyController = controller;
            controller.enqueue(new TextEncoder().encode("partial"));
          },
          pull() {
            reading();
            return new Promise<void>(() => {});
          },
          cancel,
        }),
        { headers: { "content-type": "text/plain" } },
      ),
  );
  const pending = webFetchAction.handler({} as never, {} as never, undefined, {
    parameters: { url: "https://example.com" },
    signal: caller.signal,
  } as never);
  const settled = pending.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  await ready;
  try {
    caller.abort(reason);
    expect(cancel).toHaveBeenCalledTimes(1);
  } finally {
    if (!cancel.mock.calls.length) bodyController.close();
  }
  expect(await settled).toEqual({ error: reason });
});
