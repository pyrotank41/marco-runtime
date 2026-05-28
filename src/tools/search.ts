// Web search + page fetch tools. Pairs with SearchProvider.
//
// `web_search` runs a query through the provider and returns a readable
// summary (consolidated answer + ranked results with title/url/excerpt).
// `fetch_url` pulls a single page back as clean markdown for follow-up
// reads when a search-result excerpt isn't enough.
//
// Provider errors are caught and returned as JSON `{ ok: false, message }`
// so a transient failure doesn't terminate the turn.

import { toolFromZod, z } from "marco-agent";
import type { Tool } from "marco-agent";
import type { SearchProvider } from "../types.js";

const MAX_RESULTS_CAP = 20;
const DEFAULT_MAX_RESULTS = 5;

export function createSearchTools(opts: { provider: SearchProvider }): Tool[] {
  const { provider } = opts;

  const webSearch = toolFromZod({
    name: "web_search",
    description:
      "Search the web for information. Returns ranked results with content excerpts and an optional consolidated answer. Use this for research, fact-checking, or finding current information. Results include title, URL, and a content excerpt; if more depth is needed on a specific page, follow up with fetch_url.",
    schema: z.object({
      query: z.string().min(1).describe("The search query."),
      maxResults: z
        .number()
        .int()
        .positive()
        .max(MAX_RESULTS_CAP)
        .optional()
        .describe(`Max results to return. Default ${DEFAULT_MAX_RESULTS}, cap ${MAX_RESULTS_CAP}.`),
      depth: z
        .enum(["basic", "advanced"])
        .optional()
        .describe("'basic' is faster and cheaper; 'advanced' digs deeper. Defaults to 'basic'."),
      recencyDays: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Restrict to results from the last N days. Omit for no recency filter."),
    }),
    handler: async ({ query, maxResults, depth, recencyDays }, ctx) => {
      try {
        const response = await provider.search(query, {
          maxResults,
          depth,
          recencyDays,
          signal: ctx.abortSignal,
        });
        return renderSearchResponse(response);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return JSON.stringify({ ok: false, message });
      }
    },
  });

  const fetchUrl = toolFromZod({
    name: "fetch_url",
    description:
      "Fetch a specific URL and return its content as clean markdown. Use this when a search result excerpt isn't enough and you need to read the full page. Only http/https URLs are allowed; large pages are truncated.",
    schema: z.object({
      url: z.string().url().describe("Absolute http/https URL to fetch."),
      timeoutMs: z
        .number()
        .int()
        .positive()
        .max(120_000)
        .optional()
        .describe("Per-fetch timeout in ms. Default 30000, max 120000."),
    }),
    handler: async ({ url, timeoutMs }, ctx) => {
      try {
        const result = await provider.fetch(url, {
          timeoutMs,
          signal: ctx.abortSignal,
        });
        return renderFetchResult(result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return JSON.stringify({ ok: false, message });
      }
    },
  });

  return [webSearch, fetchUrl];
}

function renderSearchResponse(response: {
  query: string;
  answer?: string;
  results: Array<{
    title: string;
    url: string;
    content: string;
    publishedDate?: string;
    score?: number;
  }>;
}): string {
  const lines: string[] = [];
  lines.push(`Search results for: ${response.query}`);
  if (response.answer) {
    lines.push("");
    lines.push(`Answer: ${response.answer}`);
  }
  lines.push("");
  if (response.results.length === 0) {
    lines.push("(no results)");
    return lines.join("\n");
  }
  response.results.forEach((r, i) => {
    lines.push(`[${i + 1}] ${r.title}`);
    lines.push(`    URL: ${r.url}`);
    if (r.publishedDate) lines.push(`    Published: ${r.publishedDate}`);
    if (typeof r.score === "number") lines.push(`    Score: ${r.score.toFixed(3)}`);
    lines.push(`    ${r.content.replace(/\s+/g, " ").trim()}`);
    lines.push("");
  });
  return lines.join("\n").trimEnd();
}

function renderFetchResult(result: { url: string; title?: string; content: string }): string {
  const header: string[] = [];
  if (result.title) header.push(`Title: ${result.title}`);
  header.push(`URL: ${result.url}`);
  return `${header.join("\n")}\n\n${result.content}`;
}
