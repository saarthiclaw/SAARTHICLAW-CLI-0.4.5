import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { ActionTracker } from "../agent/ActionTracker";
import { clipOutput } from "../agent/tool-executor";

type FirecrawlClient = {
  search: (query: string, opts: { limit?: number; sources?: string[] }) => Promise<{ web?: unknown[] }>;
  scrape: (url: string, opts: { formats: string[] }) => Promise<unknown>;
};

const clients = new Map<string, Promise<FirecrawlClient>>();

/** Firecrawl is loaded lazily so startup stays fast and it is optional. */
function getClient(apiKey: string): Promise<FirecrawlClient> {
  let c = clients.get(apiKey);
  if (!c) {
    c = import("@mendable/firecrawl-js").then((m) => {
      const Firecrawl = m.default as unknown as new (o: { apiKey: string }) => FirecrawlClient;
      return new Firecrawl({ apiKey });
    });
    clients.set(apiKey, c);
  }
  return c;
}

function field(d: unknown, key: string): string {
  if (d && typeof d === "object" && key in d) {
    const v = (d as Record<string, unknown>)[key];
    return typeof v === "string" ? v : "";
  }
  return "";
}

/**
 * Web tools (search / scrape / fetch). Returns an empty set when no
 * FIRECRAWL_API_KEY is configured, so callers can always spread the result.
 */
export function createWebTools(tracker: ActionTracker, apiKey: string | undefined, maxChars = 8000): ToolSet {
  if (!apiKey) return {};

  return {
    web_search: tool({
      description: "Search the web. Returns a list of title / url / snippet.",
      inputSchema: z.object({
        query: z.string().min(1),
        limit: z.number().int().min(1).max(10).optional().default(5),
      }),
      execute: async ({ query, limit }) => {
        const res = await (await getClient(apiKey)).search(query, { limit, sources: ["web"] });
        const items = (res.web ?? []).slice(0, limit);
        const out =
          items
            .map((d, i) => {
              const title = field(d, "title") || "(untitled)";
              return `${i + 1}. ${title}\n   ${field(d, "url")}\n   ${field(d, "snippet") || field(d, "description")}`;
            })
            .join("\n\n") || "(no results)";
        tracker.log({
          type: "code_analysis",
          path: `web_search:${query}`,
          details: { toolName: "web_search", toolResult: `${items.length} result(s)` },
          status: "executed",
        });
        return clipOutput(out, maxChars);
      },
    }),

    web_crawl: tool({
      description: "Scrape a URL into markdown text.",
      inputSchema: z.object({ url: z.string().url() }),
      execute: async ({ url }) => {
        const doc = await (await getClient(apiKey)).scrape(url, { formats: ["markdown"] });
        const md = field(doc, "markdown");
        tracker.log({
          type: "code_analysis",
          path: `web_crawl:${url}`,
          details: { toolName: "web_crawl", toolResult: `${md.length} chars` },
          status: "executed",
        });
        return clipOutput(md, maxChars) || "(empty)";
      },
    }),

    fetch_url: tool({
      description: "HTTP GET a public http(s) URL and return the response body (truncated).",
      inputSchema: z.object({ url: z.string().url() }),
      execute: async ({ url }) => {
        const u = new URL(url);
        if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("Only http(s) URLs are allowed");
        const r = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(20_000) });
        const body = await r.text();
        tracker.log({
          type: "code_analysis",
          path: `fetch:${url}`,
          details: { toolName: "fetch_url", toolResult: `HTTP ${r.status}` },
          status: "executed",
        });
        return `HTTP ${r.status}\n\n${clipOutput(body, maxChars)}`;
      },
    }),
  };
}
