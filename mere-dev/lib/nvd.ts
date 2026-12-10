/** NVD severity and the CISA known-exploited flag for CVE IDs. */

const NVD_URL = "https://services.nvd.nist.gov/rest/json/cves/2.0";
const KEV_URL =
  "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json";
const ALLOWED_HOSTS = new Set(["services.nvd.nist.gov", "www.cisa.gov"]);

export interface NvdProviders {
  fetcher: typeof fetch;
  signal: AbortSignal;
  /** Optional NVD API key; raises the request rate NVD allows. */
  apiKey?: string;
  requestTimeoutMs?: number;
  /** Replaced in tests so pacing does not wait. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export class NvdRateLimited extends Error {}

export interface NvdScore {
  score: number;
  /** Lowercase: low, medium, high or critical. */
  severity: string;
  version: string;
}

export interface NvdOutcome {
  /** Whether NVD has a record for the ID. */
  known: boolean;
  published?: string;
  score?: NvdScore;
}

const METRIC_ORDER = [
  "cvssMetricV40",
  "cvssMetricV31",
  "cvssMetricV30",
  "cvssMetricV2",
];

/** Read the best CVSS score from an NVD 2.0 response for one CVE ID. */
export function parseNvd(json: unknown): NvdOutcome {
  const vulnerabilities = (json as { vulnerabilities?: unknown[] })
    ?.vulnerabilities;
  const cve = (vulnerabilities?.[0] as { cve?: Record<string, unknown> })?.cve;
  if (!cve) return { known: false };
  const outcome: NvdOutcome = {
    known: true,
    ...(typeof cve.published === "string" ? { published: cve.published } : {}),
  };
  const metrics = (cve.metrics ?? {}) as Record<
    string,
    {
      type?: string;
      baseSeverity?: string;
      cvssData?: {
        version?: string;
        baseScore?: number;
        baseSeverity?: string;
      };
    }[]
  >;
  for (const key of METRIC_ORDER) {
    const entries = (metrics[key] ?? []).filter((entry) =>
      typeof entry.cvssData?.baseScore === "number"
    );
    const entry = entries.find((e) => e.type === "Primary") ?? entries[0];
    if (!entry?.cvssData) continue;
    const severity = entry.cvssData.baseSeverity ?? entry.baseSeverity;
    if (typeof severity !== "string") continue;
    outcome.score = {
      score: entry.cvssData.baseScore as number,
      severity: severity.toLowerCase(),
      version: entry.cvssData.version ?? key.replace("cvssMetricV", ""),
    };
    break;
  }
  return outcome;
}

async function guardedJson(
  url: string,
  providers: NvdProviders,
  headers: Record<string, string> = {},
): Promise<unknown> {
  const target = new URL(url);
  if (target.protocol !== "https:" || !ALLOWED_HOSTS.has(target.hostname)) {
    throw new Error(`refusing ${target.hostname}`);
  }
  const response = await providers.fetcher(url, {
    headers: {
      accept: "application/json",
      "user-agent": "swamp-mere",
      ...headers,
    },
    signal: AbortSignal.any([
      providers.signal,
      AbortSignal.timeout(providers.requestTimeoutMs ?? 30_000),
    ]),
    redirect: "manual",
  });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new Error(`unexpected redirect from ${target.hostname}`);
  }
  if (response.status === 403 || response.status === 429) {
    await response.body?.cancel();
    throw new NvdRateLimited(`rate limited by ${target.hostname}`);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status} from ${target.hostname}`);
  }
  return await response.json();
}

/** The set of CVE IDs in CISA's Known Exploited Vulnerabilities catalog. */
export async function fetchKev(providers: NvdProviders): Promise<Set<string>> {
  const json = await guardedJson(KEV_URL, providers) as {
    vulnerabilities?: { cveID?: string }[];
  };
  if (!Array.isArray(json.vulnerabilities)) {
    throw new Error("CISA KEV catalog has no vulnerabilities list");
  }
  return new Set(
    json.vulnerabilities.flatMap((v) =>
      typeof v.cveID === "string" ? [v.cveID.toUpperCase()] : []
    ),
  );
}

export interface Enrichment {
  /** Outcome for each ID that was looked up. */
  outcomes: Map<string, NvdOutcome>;
  /** The known-exploited set, when the catalog could be read. */
  kev?: Set<string>;
  /** IDs not looked up because of the limit or a rate limit. */
  skipped: string[];
  notes: string[];
}

/**
 * Look up each ID once, in order, up to `maxLookups`, paced so the anonymous
 * NVD limit (5 requests per 30 seconds) is not exceeded. Stops at the first
 * rate-limit response. A failed lookup is noted and does not stop the rest.
 */
export async function enrichIds(
  ids: string[],
  providers: NvdProviders,
  maxLookups: number,
): Promise<Enrichment> {
  const sleep = providers.sleep ??
    ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = providers.now ?? (() => Date.now());
  const interval = providers.apiKey ? 700 : 6_500;
  const headers: Record<string, string> = providers.apiKey
    ? { apiKey: providers.apiKey }
    : {};
  const result: Enrichment = { outcomes: new Map(), skipped: [], notes: [] };
  try {
    result.kev = await fetchKev(providers);
  } catch (error) {
    result.notes.push(
      `cisa-kev: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const unique = [...new Set(ids.map((id) => id.toUpperCase()))];
  let last = 0;
  let stopped = false;
  for (const [index, id] of unique.entries()) {
    if (stopped || index >= maxLookups) {
      result.skipped.push(id);
      continue;
    }
    const wait = last + interval - now();
    if (last !== 0 && wait > 0) await sleep(wait);
    last = now();
    try {
      const json = await guardedJson(
        `${NVD_URL}?cveId=${encodeURIComponent(id)}`,
        providers,
        headers,
      );
      result.outcomes.set(id, parseNvd(json));
    } catch (error) {
      if (error instanceof NvdRateLimited) {
        stopped = true;
        result.skipped.push(id);
        result.notes.push(
          "nvd: rate limited; remaining IDs were not looked up",
        );
      } else {
        result.notes.push(
          `nvd ${id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }
  if (result.skipped.length > 0 && !stopped) {
    result.notes.push(
      `nvd: looked up ${
        unique.length - result.skipped.length
      } of ${unique.length} IDs; raise nvdMaxLookups or set nvdApiKey for more`,
    );
  }
  return result;
}
