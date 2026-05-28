import { describe, it, expect, vi } from "vitest";
import { createSearchTools } from "../src/tools/search";
import { createTavilySearchProvider } from "../src/providers/tavily";
import type {
  SearchProvider,
  SearchResponse,
  FetchResult,
} from "../src/types";

function mockSearchProvider(overrides?: Partial<SearchProvider>): SearchProvider {
  return {
    search: vi.fn(async () => ({
      query: "default",
      results: [],
    })) as unknown as SearchProvider["search"],
    fetch: vi.fn(async (url: string) => ({
      url,
      title: "Default",
      content: "default content",
    })) as unknown as SearchProvider["fetch"],
    ...overrides,
  };
}

describe("createSearchTools", () => {
  it("returns two tools named web_search and fetch_url", () => {
    const provider = mockSearchProvider();
    const tools = createSearchTools({ provider });
    expect(tools).toHaveLength(2);
    expect(tools.map((t) => t.name).sort()).toEqual(["fetch_url", "web_search"]);
  });

  it("web_search calls provider.search with query + options and renders results as text", async () => {
    const searchResponse: SearchResponse = {
      query: "marco runtime architecture",
      answer: "Marco runtime is an opinionated agent runtime.",
      results: [
        {
          title: "Marco Runtime README",
          url: "https://example.com/marco-runtime",
          content: "Opinionated agent runtime built on marco-agent.",
          publishedDate: "2026-01-15",
          score: 0.92,
        },
        {
          title: "Architecture Notes",
          url: "https://example.com/arch",
          content: "Three layers: harness, agent, runtime.",
        },
      ],
    };
    const searchMock = vi.fn(async () => searchResponse);
    const provider = mockSearchProvider({
      search: searchMock as unknown as SearchProvider["search"],
    });
    const tools = createSearchTools({ provider });
    const webSearch = tools.find((t) => t.name === "web_search")!;

    const ctx = { abortSignal: new AbortController().signal };
    const result = await webSearch.handler(
      { query: "marco runtime architecture", maxResults: 5, depth: "basic" },
      ctx as Parameters<typeof webSearch.handler>[1],
    );

    expect(searchMock).toHaveBeenCalledTimes(1);
    const [query, opts] = searchMock.mock.calls[0];
    expect(query).toBe("marco runtime architecture");
    expect(opts).toMatchObject({ maxResults: 5, depth: "basic" });
    expect(opts.signal).toBe(ctx.abortSignal);

    expect(result).toContain("Search results for: marco runtime architecture");
    expect(result).toContain("Answer: Marco runtime is an opinionated agent runtime.");
    expect(result).toContain("[1] Marco Runtime README");
    expect(result).toContain("https://example.com/marco-runtime");
    expect(result).toContain("[2] Architecture Notes");
  });

  it("web_search handles provider errors gracefully", async () => {
    const provider = mockSearchProvider({
      search: vi.fn(async () => {
        throw new Error("upstream 503");
      }) as unknown as SearchProvider["search"],
    });
    const tools = createSearchTools({ provider });
    const webSearch = tools.find((t) => t.name === "web_search")!;
    const ctx = { abortSignal: new AbortController().signal };
    const result = await webSearch.handler(
      { query: "x" },
      ctx as Parameters<typeof webSearch.handler>[1],
    );
    const parsed = JSON.parse(result);
    expect(parsed.ok).toBe(false);
    expect(parsed.message).toContain("upstream 503");
  });

  it("fetch_url calls provider.fetch with url + options and renders the markdown", async () => {
    const fetchResult: FetchResult = {
      url: "https://example.com/article",
      title: "An Example Article",
      content: "# Heading\n\nSome body content.",
    };
    const fetchMock = vi.fn(async () => fetchResult);
    const provider = mockSearchProvider({
      fetch: fetchMock as unknown as SearchProvider["fetch"],
    });
    const tools = createSearchTools({ provider });
    const fetchUrl = tools.find((t) => t.name === "fetch_url")!;

    const ctx = { abortSignal: new AbortController().signal };
    const result = await fetchUrl.handler(
      { url: "https://example.com/article", timeoutMs: 5000 },
      ctx as Parameters<typeof fetchUrl.handler>[1],
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe("https://example.com/article");
    expect(opts).toMatchObject({ timeoutMs: 5000 });
    expect(opts.signal).toBe(ctx.abortSignal);

    expect(result).toContain("Title: An Example Article");
    expect(result).toContain("URL: https://example.com/article");
    expect(result).toContain("# Heading");
    expect(result).toContain("Some body content.");
  });

  it("fetch_url handles provider errors gracefully", async () => {
    const provider = mockSearchProvider({
      fetch: vi.fn(async () => {
        throw new Error("jina 504 timeout");
      }) as unknown as SearchProvider["fetch"],
    });
    const tools = createSearchTools({ provider });
    const fetchUrl = tools.find((t) => t.name === "fetch_url")!;
    const ctx = { abortSignal: new AbortController().signal };
    const result = await fetchUrl.handler(
      { url: "https://example.com/x" },
      ctx as Parameters<typeof fetchUrl.handler>[1],
    );
    const parsed = JSON.parse(result);
    expect(parsed.ok).toBe(false);
    expect(parsed.message).toContain("jina 504 timeout");
  });
});

describe("createTavilySearchProvider", () => {
  it("throws when apiKey is missing", () => {
    expect(() => createTavilySearchProvider({ apiKey: "" })).toThrowError(
      /apiKey is required/,
    );
  });

  it("returns a SearchProvider when apiKey is present", () => {
    const provider = createTavilySearchProvider({ apiKey: "tvly-test" });
    expect(typeof provider.search).toBe("function");
    expect(typeof provider.fetch).toBe("function");
  });
});
