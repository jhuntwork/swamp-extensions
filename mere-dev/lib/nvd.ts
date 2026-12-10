import { compareVersions } from "./versions.ts";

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

/** A span of affected versions; a missing bound is open. */
export interface AffectedRange {
  lower?: string;
  lowerInclusive?: boolean;
  upper?: string;
  upperInclusive?: boolean;
}

export interface NvdOutcome {
  /** Whether NVD has a record for the ID. */
  known: boolean;
  published?: string;
  score?: NvdScore;
  /** Lowercase product names NVD lists the CVE against. */
  products?: string[];
  /** Version ranges NVD lists as affected, when it gives any it can express. */
  ranges?: AffectedRange[];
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
  const { products, ranges } = affectedBy(cve);
  if (products.length) outcome.products = products;
  if (ranges.length) outcome.ranges = ranges;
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

/** A version number, not a commit hash or a word such as "unspecified". */
const VERSION = /^\d+(?:[._-]?[0-9A-Za-z]+)*$/;
const isVersion = (text: string | undefined): text is string =>
  text !== undefined && /^\d/.test(text) && VERSION.test(text) &&
  !/^[0-9a-f]{12,}$/i.test(text);

/** Ranges from an NVD or CNA version string such as ">= 2.51.0, < 2.51.3" or "1.11.1". */
function rangeFromText(text: string): AffectedRange | undefined {
  const range: AffectedRange = {};
  let clauses = 0;
  for (const clause of text.split(",")) {
    const match = /^\s*(<=|>=|<|>|=)?\s*([^\s]+)\s*$/.exec(clause);
    if (!match || !isVersion(match[2])) return undefined;
    clauses++;
    const [, operator, version] = match;
    if (operator === "<" || operator === "<=") {
      range.upper = version;
      range.upperInclusive = operator === "<=";
    } else if (operator === ">" || operator === ">=") {
      range.lower = version;
      range.lowerInclusive = operator === ">=";
    } else {
      range.lower = version;
      range.lowerInclusive = true;
      range.upper = version;
      range.upperInclusive = true;
    }
  }
  return clauses > 0 ? range : undefined;
}

/** The products and affected version ranges in an NVD CVE record. */
function affectedBy(
  cve: Record<string, unknown>,
): { products: string[]; ranges: AffectedRange[] } {
  const products = new Set<string>();
  const ranges: AffectedRange[] = [];
  for (const entry of (cve.affected ?? []) as { affectedData?: unknown[] }[]) {
    for (
      const data of (entry.affectedData ?? []) as {
        product?: string;
        versions?: {
          version?: string;
          lessThan?: string;
          lessThanOrEqual?: string;
          status?: string;
          versionType?: string;
        }[];
      }[]
    ) {
      if (typeof data.product === "string") {
        products.add(data.product.toLowerCase());
      }
      for (const v of data.versions ?? []) {
        if (v.status !== "affected" || v.versionType === "git") continue;
        const upper = v.lessThan ?? v.lessThanOrEqual;
        if (upper !== undefined) {
          if (!isVersion(upper)) continue;
          ranges.push({
            ...(isVersion(v.version)
              ? { lower: v.version, lowerInclusive: true }
              : {}),
            upper,
            upperInclusive: v.lessThanOrEqual !== undefined,
          });
        } else if (v.version !== undefined) {
          const range = rangeFromText(v.version);
          if (range) ranges.push(range);
        }
      }
    }
  }
  const configurations = (cve.configurations ?? []) as {
    nodes?: {
      cpeMatch?: {
        criteria?: string;
        vulnerable?: boolean;
        versionStartIncluding?: string;
        versionStartExcluding?: string;
        versionEndIncluding?: string;
        versionEndExcluding?: string;
      }[];
    }[];
  }[];
  for (const configuration of configurations) {
    for (const node of configuration.nodes ?? []) {
      for (const match of node.cpeMatch ?? []) {
        const parts = match.criteria?.split(":") ?? [];
        if (parts[2] === "a" && parts[4]) products.add(parts[4].toLowerCase());
        if (match.vulnerable === false) continue;
        const range: AffectedRange = {};
        if (match.versionStartIncluding) {
          range.lower = match.versionStartIncluding;
          range.lowerInclusive = true;
        } else if (match.versionStartExcluding) {
          range.lower = match.versionStartExcluding;
          range.lowerInclusive = false;
        }
        if (match.versionEndIncluding) {
          range.upper = match.versionEndIncluding;
          range.upperInclusive = true;
        } else if (match.versionEndExcluding) {
          range.upper = match.versionEndExcluding;
          range.upperInclusive = false;
        }
        const exact = parts[5];
        if (
          range.lower === undefined && range.upper === undefined &&
          isVersion(exact)
        ) {
          range.lower = exact;
          range.lowerInclusive = true;
          range.upper = exact;
          range.upperInclusive = true;
        }
        if (range.lower !== undefined || range.upper !== undefined) {
          if (
            (range.lower === undefined || isVersion(range.lower)) &&
            (range.upper === undefined || isVersion(range.upper))
          ) ranges.push(range);
        }
      }
    }
  }
  return { products: [...products], ranges };
}

/**
 * Whether `version` is inside any of the ranges: true or false, or undefined
 * when there are no ranges to judge by.
 */
export function affectsVersion(
  ranges: AffectedRange[] | undefined,
  version: string,
): boolean | undefined {
  if (!ranges || ranges.length === 0) return undefined;
  return ranges.some((range) => {
    if (range.lower !== undefined) {
      const c = compareVersions(version, range.lower);
      if (c < 0 || (c === 0 && !range.lowerInclusive)) return false;
    }
    if (range.upper !== undefined) {
      const c = compareVersions(version, range.upper);
      if (c > 0 || (c === 0 && !range.upperInclusive)) return false;
    }
    return true;
  });
}
