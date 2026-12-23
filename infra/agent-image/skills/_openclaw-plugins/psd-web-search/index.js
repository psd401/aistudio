/**
 * OpenClaw's `web_search`, answered by Amazon Bedrock AgentCore Web Search.
 *
 * Searches stay inside the district's AWS account. This process holds no AWS
 * credential: the root-owned relay (mantle_proxy.py, /aws-skill/web-search)
 * makes the one AWS call this can ask for.
 *
 * This is the only web-search plugin in the image, on purpose. If openclaw.json
 * ever named a provider that is not loaded, OpenClaw would quietly try any
 * other one it has.
 */

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import {
  buildSearchCacheKey,
  externalContentStamp,
  readCachedSearchPayload,
  resolveSearchCacheTtlMs,
  resolveSearchTimeoutSeconds,
  resolveSiteName,
  wrapWebContent,
  writeCachedSearchPayload,
} from "openclaw/plugin-sdk/provider-web-search";
import { createWebSearchProviderContractFields } from "openclaw/plugin-sdk/provider-web-search-contract";

const PROVIDER_ID = "agentcore";
const RELAY_URL = "http://127.0.0.1:18791/aws-skill/web-search";
export const MAX_QUERY_CHARS = 200;
const MAX_RESULTS = 10;
const DEFAULT_RESULTS = 5;
// Keeps ten long pages from filling the conversation. web_fetch reads the rest.
const MAX_TEXT_CHARS = 2_500;

const parameters = {
  type: "object",
  properties: {
    query: {
      type: "string",
      maxLength: MAX_QUERY_CHARS,
      description:
        "What to find, as one short question or phrase (200 characters at most). For a question with several parts, search once for each part. Never include the name of a student or other private details.",
    },
    count: {
      type: "integer",
      minimum: 1,
      maximum: MAX_RESULTS,
      description: "Number of results (1-10). Default 5.",
    },
    domains: {
      type: "array",
      items: { type: "string" },
      maxItems: 20,
      description:
        'Only return pages from these exact sites, such as ["ospi.k12.wa.us"]. A subdomain has to be listed by itself.',
    },
    published_after: {
      type: "string",
      description: "Only return pages published on or after this date (YYYY-MM-DD).",
    },
  },
  required: ["query"],
  additionalProperties: false,
};

function invalid(message) {
  return { error: "invalid_web_search_request", message };
}

function requestedCount(value) {
  const count = Number.isInteger(value) ? value : DEFAULT_RESULTS;
  return Math.min(Math.max(count, 1), MAX_RESULTS);
}

/** The relay's request for these tool arguments, or an error the model can act on. */
export function buildRequest(args, defaultCount) {
  const query = typeof args.query === "string" ? args.query.trim() : "";
  if (!query) return invalid("query is required.");
  if (query.length > MAX_QUERY_CHARS) {
    return invalid(
      `query is ${query.length} characters and the limit is ${MAX_QUERY_CHARS}. Shorten it, or split it into separate searches.`,
    );
  }
  const domains = Array.isArray(args.domains)
    ? args.domains
        .filter((domain) => typeof domain === "string")
        .map((domain) => domain.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, ""))
        .filter(Boolean)
    : [];
  const after = typeof args.published_after === "string" ? args.published_after.trim() : "";
  if (after && !/^\d{4}-\d{2}-\d{2}$/.test(after)) {
    return invalid("published_after must be a date such as 2026-09-01.");
  }
  return {
    query,
    maxResults: requestedCount(args.count ?? defaultCount),
    ...(domains.length > 0 ? { domains } : {}),
    ...(after ? { publishedAfter: after } : {}),
  };
}

function wrappedResult(result) {
  const text = typeof result.text === "string" ? result.text : "";
  return {
    title: wrapWebContent(typeof result.title === "string" ? result.title : "", "web_search"),
    url: result.url,
    description: wrapWebContent(text.slice(0, MAX_TEXT_CHARS), "web_search"),
    published: typeof result.publishedAt === "string" ? result.publishedAt : undefined,
    siteName: resolveSiteName(result.url) || undefined,
  };
}

async function search(request, timeoutSeconds, signal) {
  const timeout = AbortSignal.timeout(timeoutSeconds * 1000);
  const response = await fetch(RELAY_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Web search failed (HTTP ${response.status}): ${text.slice(0, 300)}`);
  }
  const results = JSON.parse(text).results;
  if (!Array.isArray(results)) throw new Error("Web search returned no result list");
  // Amazon's terms require a source link on anything shown, so a result without
  // one can't be used.
  return results.filter((result) => typeof result?.url === "string" && /^https?:\/\//.test(result.url));
}

export async function executeSearch(args, { searchConfig, signal } = {}) {
  signal?.throwIfAborted();
  const request = buildRequest(args, searchConfig?.maxResults);
  if (request.error) return request;
  const cacheKey = buildSearchCacheKey([PROVIDER_ID, JSON.stringify(request)]);
  const cacheTtlMs = resolveSearchCacheTtlMs(searchConfig);
  const cached = readCachedSearchPayload(cacheKey, cacheTtlMs);
  if (cached) return cached;
  const start = Date.now();
  const results = await search(request, resolveSearchTimeoutSeconds(searchConfig), signal);
  const payload = {
    query: request.query,
    provider: PROVIDER_ID,
    count: results.length,
    tookMs: Date.now() - start,
    externalContent: externalContentStamp(PROVIDER_ID),
    results: results.map(wrappedResult),
  };
  writeCachedSearchPayload(cacheKey, payload, cacheTtlMs);
  return payload;
}

export default definePluginEntry({
  id: "psd-web-search",
  name: "PSD web search",
  description: "web_search through Amazon Bedrock AgentCore Web Search",
  register(api) {
    api.registerWebSearchProvider({
      id: PROVIDER_ID,
      label: "Amazon web search",
      hint: "AgentCore Web Search through the root relay",
      configPath: null,
      onboardingScopes: ["text-inference"],
      requiresCredential: false,
      envVars: [],
      placeholder: "(no key needed)",
      signupUrl: "https://aws.amazon.com/bedrock/agentcore/",
      docsUrl: "https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/web-search-api.html",
      credentialPath: "",
      ...createWebSearchProviderContractFields({
        credentialPath: "",
        searchCredential: { type: "scoped", scopeId: PROVIDER_ID },
        selectionPluginId: "psd-web-search",
      }),
      createTool: (ctx) => ({
        description:
          "Search the web. Returns page titles, links, dates and extracts. Give the link for anything you use from the results. Open a page with web_fetch when the extract isn't enough.",
        parameters,
        execute: (args, context) =>
          executeSearch(args, { searchConfig: ctx.searchConfig, signal: context?.signal }),
      }),
    });
  },
});
