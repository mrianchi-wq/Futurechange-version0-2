export type RemotiveJob = {
  id: number;
  title: string;
  company_name: string;
  candidate_required_location: string;
  job_type: string;
  category: string;
  url: string;
  description: string;
  publication_date: string;
  salary?: string;
};

type RemotivePayload = { jobs?: unknown[] };

function text(value: unknown, max = 12000): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function safeHttpsUrl(value: unknown): string | null {
  const raw = text(value, 2048);
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export function normalizeRemotiveJobs(payload: RemotivePayload): RemotiveJob[] {
  if (!Array.isArray(payload.jobs)) return [];
  const seen = new Set<number>();
  const jobs: RemotiveJob[] = [];
  for (const item of payload.jobs.slice(0, 100)) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const id = Number(row.id);
    const url = safeHttpsUrl(row.url);
    const title = text(row.title, 240);
    const company = text(row.company_name, 200);
    if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id) || !url || !title || !company) continue;
    seen.add(id);
    jobs.push({
      id,
      title,
      company_name: company,
      candidate_required_location: text(row.candidate_required_location, 240) || "Remote",
      job_type: text(row.job_type, 80) || "full-time",
      category: text(row.category, 120),
      url,
      description: text(row.description, 12000),
      publication_date: text(row.publication_date, 80),
      salary: text(row.salary, 120)
    });
  }
  return jobs;
}

/**
 * Fixed-host adapter for Remotive's public remote-jobs API.
 * The caller must first verify that the source is approved and its terms review is current.
 * No caller-controlled URL is accepted, preventing SSRF through this adapter.
 */
export async function searchRemotiveJobs(
  query: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}
): Promise<RemotiveJob[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 8000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const url = new URL("https://remotive.com/api/remote-jobs");
    const normalizedQuery = query.trim().slice(0, 160);
    if (normalizedQuery) url.searchParams.set("search", normalizedQuery);
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json", "User-Agent": "FutureChange/0.2 job-discovery" },
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`Remotive job source returned HTTP ${response.status}.`);
    const payload = await response.json() as RemotivePayload;
    return normalizeRemotiveJobs(payload);
  } finally {
    clearTimeout(timer);
  }
}
