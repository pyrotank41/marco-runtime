// Concrete SearchProvider implementation:
//   - `search()` hits Tavily (https://api.tavily.com/search)
//   - `fetch()` hits Jina Reader (https://r.jina.ai/<encoded-url>)
//
// Tavily is purpose-built for LLM tool calls: returns ranked results with
// content excerpts already extracted, plus an optional consolidated answer.
// Jina Reader is free, no API key, returns clean markdown — ideal companion
// when an agent needs to read a specific page in depth.

import type {
  SearchProvider,
  SearchOptions,
  SearchResponse,
  FetchOptions,
  FetchResult,
} from "../types.js";

export type TavilySearchProviderOptions = {
  /** Tavily API key. Get one at https://tavily.com */
  apiKey: string;
  /** Override the Tavily endpoint (for self-hosted forks). */
  tavilyEndpoint?: string;
  /** Override the Jina Reader endpoint. */
  jinaEndpoint?: string;
  /** Default max results. Tavily caps at 20. */
  defaultMaxResults?: number;
  /** Default search depth. Tavily: 'basic' (cheaper, faster) | 'advanced'. */
  defaultDepth?: "basic" | "advanced";
};

const DEFAULT_TAVILY_ENDPOINT = "https://api.tavily.com/search";
const DEFAULT_JINA_ENDPOINT = "https://r.jina.ai";
const DEFAULT_MAX_RESULTS = 5;
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const MAX_FETCH_CONTENT_BYTES = 512 * 1024;

export function createTavilySearchProvider(opts: TavilySearchProviderOptions): SearchProvider {
  const {
    apiKey,
    tavilyEndpoint = DEFAULT_TAVILY_ENDPOINT,
    jinaEndpoint = DEFAULT_JINA_ENDPOINT,
    defaultMaxResults = DEFAULT_MAX_RESULTS,
    defaultDepth = "basic",
  } = opts;
  if (!apiKey) throw new Error("TavilySearchProvider: apiKey is required");

  return {
    async search(query, options) {
      const body = {
        query,
        api_key: apiKey,
        search_depth: options?.depth ?? defaultDepth,
        max_results: Math.min(options?.maxResults ?? defaultMaxResults, 20),
        include_answer: true,
        ...(options?.recencyDays ? { days: options.recencyDays } : {}),
      };
      const res = await globalThis.fetch(tavilyEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: options?.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`Tavily search failed: ${res.status} ${text.slice(0, 200)}`);
      }
      const data = (await res.json()) as {
        query: string;
        answer?: string;
        results?: Array<{
          title: string;
          url: string;
          content: string;
          published_date?: string;
          score?: number;
        }>;
      };
      return {
        query: data.query ?? query,
        answer: data.answer,
        results: (data.results ?? []).map((r) => ({
          title: r.title,
          url: r.url,
          content: r.content,
          publishedDate: r.published_date,
          score: r.score,
        })),
      };
    },

    async fetch(url, options) {
      if (!/^https?:\/\//.test(url)) {
        throw new Error(`fetch: only http/https URLs allowed, got "${url.slice(0, 60)}"`);
      }
      const jinaUrl = `${jinaEndpoint}/${url}`;
      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(),
        options?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS,
      );
      // Compose abort signal from caller + timeout
      const callerSignal = options?.signal;
      if (callerSignal) {
        callerSignal.addEventListener("abort", () => controller.abort(), { once: true });
        if (callerSignal.aborted) controller.abort();
      }
      try {
        const res = await globalThis.fetch(jinaUrl, {
          headers: { Accept: "text/markdown" },
          signal: controller.signal,
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new Error(`Jina fetch failed: ${res.status} ${text.slice(0, 200)}`);
        }
        const raw = await res.text();
        const content = raw.length > MAX_FETCH_CONTENT_BYTES
          ? raw.slice(0, MAX_FETCH_CONTENT_BYTES) + "\n\n[... content truncated ...]"
          : raw;
        // Jina Reader's output often starts with "Title: ..." then "URL Source: ..." then content.
        const titleMatch = /^Title:\s*(.+)$/m.exec(raw);
        return {
          url,
          title: titleMatch?.[1]?.trim(),
          content,
        };
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}
