import { afterEach, beforeEach, expect, mock, test } from "bun:test";

// OpenClaw supplies these modules inside the image. The real registration is
// checked by `openclaw plugins inspect` in the Dockerfile.
mock.module("openclaw/plugin-sdk/plugin-entry", () => ({ definePluginEntry: (entry) => entry }));
mock.module("openclaw/plugin-sdk/provider-web-search-contract", () => ({
  createWebSearchProviderContractFields: () => ({}),
}));
mock.module("openclaw/plugin-sdk/provider-web-search", () => ({
  buildSearchCacheKey: (parts) => parts.join(":"),
  externalContentStamp: (provider) => ({ untrusted: true, provider }),
  readCachedSearchPayload: () => undefined,
  resolveSearchCacheTtlMs: () => 0,
  resolveSearchTimeoutSeconds: () => 5,
  resolveSiteName: (url) => new URL(url).hostname,
  wrapWebContent: (text) => `<untrusted>${text}</untrusted>`,
  writeCachedSearchPayload: () => {},
}));

const { buildRequest, executeSearch } = await import("./index.js");
const realFetch = globalThis.fetch;
let calls;

function relayAnswers(status, body) {
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify(body), { status });
  };
}

beforeEach(() => {
  calls = [];
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("builds a bounded request", () => {
  expect(
    buildRequest({
      query: "  CTSO funding ",
      count: 50,
      domains: ["https://OSPI.k12.wa.us/ctso"],
      published_after: "2026-09-01",
    }),
  ).toEqual({
    query: "CTSO funding",
    maxResults: 10,
    domains: ["ospi.k12.wa.us"],
    publishedAfter: "2026-09-01",
  });
  expect(buildRequest({ query: "a" }, 7).maxResults).toBe(7);
});

test("tells the model how to fix a request it can't send", async () => {
  relayAnswers(200, { results: [] });
  expect((await executeSearch({ query: "x".repeat(201) })).message).toContain("limit is 200");
  expect((await executeSearch({})).error).toBe("invalid_web_search_request");
  expect((await executeSearch({ query: "a", published_after: "last week" })).message).toContain("date");
  expect(calls).toEqual([]);
});

test("wraps what pages say and drops results without a link", async () => {
  relayAnswers(200, {
    results: [
      { title: "CTSO", url: "https://ospi.k12.wa.us/a", text: "x".repeat(9000), publishedAt: "2026-10-01" },
      { title: "No link", text: "y" },
      { title: "Bad link", url: "javascript:alert(1)", text: "z" },
    ],
  });
  const payload = await executeSearch({ query: "CTSO" });
  expect(payload.count).toBe(1);
  expect(payload.externalContent.untrusted).toBe(true);
  expect(payload.results[0].title).toBe("<untrusted>CTSO</untrusted>");
  expect(payload.results[0].description.length).toBeLessThan(2600);
  expect(payload.results[0].siteName).toBe("ospi.k12.wa.us");
});

test("a failed search is an error, never an empty result", async () => {
  relayAnswers(502, { error: "Web search is unavailable" });
  await expect(executeSearch({ query: "CTSO" })).rejects.toThrow("HTTP 502");
});
