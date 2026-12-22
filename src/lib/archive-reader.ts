// Strict, keyset-paginated archive reads. Never publish partial data as a total.
// No credentials is the existing offline/CI mode; configured failures throw.
export function archiveConfigured(): boolean {
  return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
}

const READ_BUDGET_MS = 50_000;

// Half-open slug interval [from, to). Bounds are only ever compared by the
// database, so consecutive ranges are exhaustive and disjoint whatever its
// collation, and concatenating them preserves the global slug order.
type SlugRange = { from?: string; to?: string };

export async function* archivePages<T extends { slug: string }>(
  query: string,
  snapshot = new Date().toISOString(),
  range: SlugRange = {},
  deadline = Date.now() + READ_BUDGET_MS,
): AsyncGenerator<T[]> {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return;
  let cursor: string | null = null;
  for (;;) {
    if (Date.now() >= deadline) throw new Error("Archive read deadline exceeded");
    const params = new URLSearchParams(query);
    params.set("order", "slug.asc");
    params.set("limit", "1000");
    params.set("created_at", `lte.${snapshot}`);
    if (cursor) params.set("slug", `gt.${cursor}`);
    else if (range.from) params.set("slug", `gte.${range.from}`);
    if (range.to) params.append("slug", `lt.${range.to}`);
    const response = await fetch(`${url.replace(/\/$/, "")}/rest/v1/fire_events?${params}`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
      cache: "no-store",
      signal: AbortSignal.timeout(Math.min(8000, Math.max(1, deadline - Date.now()))),
    });
    if (!response.ok) throw new Error(`Archive unavailable (HTTP ${response.status})`);
    const rows: T[] = await response.json();
    if (!Array.isArray(rows) || rows.some((r) => !r || typeof r.slug !== "string")) {
      throw new Error("Invalid archive response");
    }
    if (!rows.length) return;
    const next = rows[rows.length - 1].slug;
    if (cursor !== null && next <= cursor) throw new Error("Archive cursor did not advance");
    yield rows;
    cursor = next;
    // Continue even after a short page: upstream row limits can change.
  }
}

export async function readArchive<T extends { slug: string }>(query: string): Promise<T[]> {
  const rows: T[] = [];
  for await (const page of archivePages<T>(query)) rows.push(...page);
  return rows;
}

// Whole-archive read. Sequential pages took 49 s for 94 700 fires (Dec. 2026),
// one second short of the budget: slug ranges are read a few at a time instead.
// Same guarantees as readArchive: one snapshot, one deadline, all or nothing.
const SLUG_BOUNDS = ["b", "c", "e", "h", "k", "m", "o", "q", "s", "t"];
const RANGE_CONCURRENCY = 4;

export async function readFullArchive<T extends { slug: string }>(query: string): Promise<T[]> {
  const snapshot = new Date().toISOString();
  const deadline = Date.now() + READ_BUDGET_MS;
  const ranges: SlugRange[] = [undefined, ...SLUG_BOUNDS].map((from, i) => ({ from, to: SLUG_BOUNDS[i] }));
  const parts: T[][] = ranges.map(() => []);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < ranges.length) {
      const i = next++;
      try {
        for await (const page of archivePages<T>(query, snapshot, ranges[i], deadline)) {
          if (failed) return;
          parts[i].push(...page);
        }
      } catch (error) {
        failed = true; // stop the other workers: the result is discarded anyway
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: RANGE_CONCURRENCY }, worker));
  return parts.flat();
}
