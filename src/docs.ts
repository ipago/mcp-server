export type DocPage = { url: string; title: string; body: string };
export type DocHit = { url: string; title: string; excerpt: string; score: number };

const EXCERPT_MAX = 400;

/** Parses the llms-full.txt format: pages separated by `---`, `Source: <url>`, then `# Title` and the body. */
export function parseLlmsFull(text: string): DocPage[] {
  const pages: DocPage[] = [];
  const chunks = text.replace(/\r\n/g, "\n").split(/^---\n\nSource: /m).slice(1);
  for (const chunk of chunks) {
    const nl = chunk.indexOf("\n");
    const url = (nl === -1 ? chunk : chunk.slice(0, nl)).trim();
    const rest = nl === -1 ? "" : chunk.slice(nl + 1).replace(/^\n+/, "");
    const m = /^# (.*)\n?/.exec(rest);
    const title = m ? m[1]!.trim() : url;
    const body = (m ? rest.slice(m[0].length) : rest).trim();
    if (url) pages.push({ url, title, body });
  }
  return pages;
}

function excerptAround(body: string, terms: string[]): string {
  const lower = body.toLowerCase();
  let at = -1;
  for (const t of terms) {
    const i = lower.indexOf(t);
    if (i !== -1 && (at === -1 || i < at)) at = i;
  }
  if (at === -1) return body.slice(0, EXCERPT_MAX).trim();
  const start = Math.max(0, at - 100);
  return body.slice(start, start + EXCERPT_MAX).trim();
}

function countOccurrences(haystack: string, needle: string): number {
  let n = 0;
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + needle.length)) n++;
  return n;
}

/** Scores per term: a title hit weighs 3, each body occurrence 1. */
export function searchDocs(pages: DocPage[], query: string, limit = 5): DocHit[] {
  const terms = [...new Set(query.slice(0, 200).toLowerCase().split(/\s+/).filter(Boolean))].slice(0, 20);
  if (terms.length === 0) return [];
  const hits: DocHit[] = [];
  for (const p of pages) {
    const title = p.title.toLowerCase();
    const body = p.body.toLowerCase();
    let score = 0;
    for (const t of terms) {
      if (title.includes(t)) score += 3;
      score += countOccurrences(body, t);
    }
    if (score > 0) hits.push({ url: p.url, title: p.title, excerpt: excerptAround(p.body, terms), score });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

/** A doc slug is `dev/...` or `creators/...` made of lowercase segments: no scheme, traversal or dots. */
export function isSafeDocSlug(slug: string): boolean {
  return slug.length <= 200 && /^(dev|creators)(\/[a-z0-9-]+)+$/.test(slug);
}

export type DocsSourceOptions = {
  docsUrl: string;
  fetchImpl?: typeof fetch;
  ttlMs?: number;
  now?: () => number;
  timeoutMs?: number;
};

export function createDocsSource(opts: DocsSourceOptions) {
  const base = opts.docsUrl.replace(/\/+$/, "");
  const fetchImpl = opts.fetchImpl ?? fetch;
  const ttlMs = opts.ttlMs ?? 600_000;
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? 10_000;

  const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
  const MAX_PAGE_CACHE_ENTRIES = 200;

  async function getText(url: string, label: string): Promise<string> {
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ctrl.abort();
        reject(new Error(`Documentation request (${label}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    try {
      return await Promise.race([
        (async () => {
          const res = await fetchImpl(url, { signal: ctrl.signal, redirect: "error" });
          if (!res.ok) throw new Error(`Documentation request (${label}) failed with status ${res.status}`);
          const text = await res.text();
          if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
            throw new Error(`Documentation response (${label}) exceeded size limit`);
          }
          return text;
        })(),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  let cache: { pages: DocPage[]; at: number } | null = null;
  const pageCache = new Map<string, { text: string; at: number }>();
  // One load at a time: concurrent callers on a cold or expired cache share this promise instead
  // of each downloading and parsing llms-full.txt. Cleared when it settles, and a failure is never
  // written to the cache, so the next call after a failed load fetches again.
  let inflight: Promise<DocPage[]> | null = null;

  return {
    pages(): Promise<DocPage[]> {
      if (cache && now() - cache.at < ttlMs) return Promise.resolve(cache.pages);
      if (inflight) return inflight;
      const load = (async () => {
        try {
          const pages = parseLlmsFull(await getText(`${base}/llms-full.txt`, "index"));
          cache = { pages, at: now() };
          return pages;
        } finally {
          inflight = null;
        }
      })();
      inflight = load;
      return load;
    },
    async page(slug: string): Promise<string> {
      if (!isSafeDocSlug(slug)) throw new Error(`Unsafe doc slug: ${JSON.stringify(slug)}`);
      const hit = pageCache.get(slug);
      if (hit && now() - hit.at < ttlMs) return hit.text;
      const text = await getText(`${base}/md/${slug}`, slug);
      if (pageCache.size >= MAX_PAGE_CACHE_ENTRIES) {
        const oldestKey = pageCache.keys().next().value;
        if (oldestKey !== undefined) pageCache.delete(oldestKey);
      }
      pageCache.set(slug, { text, at: now() });
      return text;
    },
  };
}
