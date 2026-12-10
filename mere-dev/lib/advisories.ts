import { affectsVersion, type Enrichment } from "./nvd.ts";
import { compareVersions } from "./versions.ts";

/** One security advisory that applies to the current version of a recipe. */
export interface Advisory {
  /** CVE ID when one exists, otherwise the database's own ID. */
  id: string;
  aliases: string[];
  source: "osv" | "ghsa" | "notes";
  severity?: string;
  summary?: string;
  /** Version that fixes it, when the source states one. */
  fixedIn?: string;
  /** CVSS base score from NVD. */
  cvss?: number;
  /** True when CISA's catalog lists the CVE as exploited in the wild. */
  knownExploited?: boolean;
  /** When NVD published the CVE. */
  published?: string;
}

export interface SourceNote {
  source: string;
  ok: boolean;
  note?: string;
}

export interface AdvisoryResult {
  status: "fixed" | "none-known" | "no-data";
  advisories: Advisory[];
  sources: SourceNote[];
  /** Whether a source knows the package at all, so an empty list can mean none-known. */
  tracked?: boolean;
}

/** The status when nothing is left to fix: none-known if a source tracks the package. */
export function statusWithoutAdvisories(
  result: AdvisoryResult,
): AdvisoryResult["status"] {
  return result.tracked ? "none-known" : "no-data";
}

export interface AdvisoryProviders {
  fetcher: typeof fetch;
  signal: AbortSignal;
  githubToken?: string;
  osvBaseUrl?: string;
  githubApiUrl?: string;
  ecosystems: string[];
  /** Maps a recipe name to the package name used by the OSV ecosystems. */
  nameAliases: Record<string, string>;
  requestTimeoutMs?: number;
}

const OSV_MAX_PAGES = 20;
const GHSA_MAX_PAGES = 10;

export interface OsvVuln {
  id: string;
  aliases?: string[];
  summary?: string;
  database_specific?: { severity?: unknown };
}

async function requestWithLink(
  url: string,
  providers: AdvisoryProviders,
  init: RequestInit = {},
): Promise<{ json: unknown; next?: string }> {
  const timeoutMs = providers.requestTimeoutMs ?? 20_000;
  const response = await providers.fetcher(url, {
    ...init,
    signal: AbortSignal.any([
      providers.signal,
      AbortSignal.timeout(timeoutMs),
    ]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status} from ${new URL(url).host}`);
  }
  const next = /<([^>]+)>;\s*rel="next"/.exec(
    response.headers.get("link") ?? "",
  )?.[1];
  return { json: await response.json(), ...(next ? { next } : {}) };
}

async function request(
  url: string,
  providers: AdvisoryProviders,
  init: RequestInit = {},
): Promise<unknown> {
  return (await requestWithLink(url, providers, init)).json;
}

/**
 * The version string an ecosystem expects for an upstream version. Debian
 * orders `1.2` before `1.2-1`, and fixes usually land as `1.2-1`, so a bare
 * upstream version would report advisories Debian already fixed in it.
 */
export function ecosystemVersion(ecosystem: string, version: string): string {
  return ecosystem.startsWith("Debian") ? `${version}-1` : version;
}

/** Every OSV vulnerability that affects `version` of `name` in `ecosystem`. */
export async function queryOsv(
  ecosystem: string,
  name: string,
  version: string | undefined,
  providers: AdvisoryProviders,
): Promise<OsvVuln[]> {
  const base = providers.osvBaseUrl ?? "https://api.osv.dev";
  const found: OsvVuln[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < OSV_MAX_PAGES; page++) {
    const body = {
      package: { name, ecosystem },
      ...(version ? { version } : {}),
      ...(pageToken ? { page_token: pageToken } : {}),
    };
    const json = await request(`${base}/v1/query`, providers, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }) as { vulns?: OsvVuln[]; next_page_token?: string };
    found.push(...(json.vulns ?? []));
    pageToken = json.next_page_token;
    if (!pageToken) return found;
  }
  // Partial lists would understate the advisories a bump fixes.
  throw new Error(`more than ${OSV_MAX_PAGES} pages of results for ${name}`);
}

/** The CVE ID when the record has one, else the record's own ID. */
export function canonicalId(vuln: OsvVuln): string {
  const all = [vuln.id, ...(vuln.aliases ?? [])];
  const cve = all.find((id) => /^CVE-\d{4}-\d+$/.test(id));
  if (cve) return cve;
  const embedded = /^[A-Z]+-(CVE-\d{4}-\d+)$/.exec(vuln.id);
  return embedded ? embedded[1] : vuln.id;
}

function toAdvisory(vuln: OsvVuln): Advisory {
  const id = canonicalId(vuln);
  const severity = vuln.database_specific?.severity;
  return {
    id,
    aliases: [vuln.id, ...(vuln.aliases ?? [])].filter((a) => a !== id),
    source: "osv",
    ...(typeof severity === "string"
      ? { severity: severity.toLowerCase() }
      : {}),
    ...(vuln.summary ? { summary: vuln.summary.slice(0, 200) } : {}),
  };
}

/**
 * Advisories that affect `current` but not `target`, from OSV. `tracked` is
 * true when any queried ecosystem knows the package at all, so an empty
 * result can be told apart from missing coverage.
 */
export async function osvFixedBetween(
  name: string,
  current: string,
  target: string,
  providers: AdvisoryProviders,
): Promise<{ advisories: Advisory[]; tracked: boolean; notes: SourceNote[] }> {
  const pkg = providers.nameAliases[name] ?? name;
  const byId = new Map<string, Advisory>();
  const notes: SourceNote[] = [];
  let tracked = false;
  for (const ecosystem of providers.ecosystems) {
    const source = `osv:${ecosystem}`;
    try {
      const [now, later] = await Promise.all([
        queryOsv(
          ecosystem,
          pkg,
          ecosystemVersion(ecosystem, current),
          providers,
        ),
        queryOsv(
          ecosystem,
          pkg,
          ecosystemVersion(ecosystem, target),
          providers,
        ),
      ]);
      const stillAffected = new Set(later.map(canonicalId));
      for (const vuln of now) {
        const id = canonicalId(vuln);
        if (stillAffected.has(id) || byId.has(id)) continue;
        byId.set(id, toAdvisory(vuln));
      }
      if (now.length > 0) {
        tracked = true;
      } else if (!tracked) {
        // Nothing affects this version; the package may still be covered.
        tracked = (await queryOsv(ecosystem, pkg, undefined, providers))
          .length > 0;
      }
      notes.push({ source, ok: true });
    } catch (error) {
      notes.push({
        source,
        ok: false,
        note: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { advisories: [...byId.values()], tracked, notes };
}

interface GithubAdvisory {
  ghsa_id: string;
  cve_id?: string | null;
  severity?: string | null;
  summary?: string | null;
  withdrawn_at?: string | null;
  vulnerabilities?: { patched_versions?: string | null }[];
}

/** Versions named in a GitHub `patched_versions` string, such as ">= 1.2.3, 2.0". */
export function patchedVersions(text: string | null | undefined): string[] {
  if (!text || /^\s*none\s*$/i.test(text)) return [];
  return text.split(/[,|]/).map((part) =>
    /\d+(?:\.\d+)*[A-Za-z0-9._~+-]*/.exec(part)?.[0]
  ).filter((v): v is string => Boolean(v));
}

/**
 * Published GitHub advisories for the repository whose fix version lies
 * after `current` and at or before `target`.
 */
export async function ghsaFixedBetween(
  owner: string,
  repo: string,
  current: string,
  target: string,
  providers: AdvisoryProviders,
): Promise<{ advisories: Advisory[]; note: SourceNote }> {
  const source = "ghsa";
  const base = providers.githubApiUrl ?? "https://api.github.com";
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "swamp-mere",
    ...(providers.githubToken
      ? { authorization: `Bearer ${providers.githubToken}` }
      : {}),
  };
  try {
    const all: GithubAdvisory[] = [];
    // Cursor pagination: only the Link header leads to the next page.
    let url: string | undefined =
      `${base}/repos/${owner}/${repo}/security-advisories?state=published&per_page=100`;
    for (let page = 0; url; page++) {
      if (page >= GHSA_MAX_PAGES) {
        throw new Error(`more than ${GHSA_MAX_PAGES} pages of advisories`);
      }
      const reply: { json: unknown; next?: string } = await requestWithLink(
        url,
        providers,
        { headers },
      );
      all.push(...reply.json as GithubAdvisory[]);
      if (
        reply.next && new URL(reply.next).origin !== new URL(base).origin
      ) {
        // The token travels with every request; never send it elsewhere.
        throw new Error("pagination link leaves the GitHub API host");
      }
      url = reply.next;
    }
    const advisories: Advisory[] = [];
    for (const item of all) {
      if (item.withdrawn_at) continue;
      const fixes = (item.vulnerabilities ?? []).flatMap((v) =>
        patchedVersions(v.patched_versions)
      );
      const fixedIn = fixes.find((v) =>
        compareVersions(v, current) > 0 && compareVersions(v, target) <= 0
      );
      if (!fixedIn) continue;
      advisories.push({
        id: item.cve_id || item.ghsa_id,
        aliases: item.cve_id ? [item.ghsa_id] : [],
        source: "ghsa",
        ...(item.severity ? { severity: item.severity } : {}),
        ...(item.summary ? { summary: item.summary.slice(0, 200) } : {}),
        fixedIn,
      });
    }
    return { advisories, note: { source, ok: true } };
  } catch (error) {
    return {
      advisories: [],
      note: {
        source,
        ok: false,
        note: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/** Merge advisories from several sources by ID, keeping the richer record. */
export function mergeAdvisories(lists: Advisory[][]): Advisory[] {
  const byId = new Map<string, Advisory>();
  for (const advisory of lists.flat()) {
    const known = byId.get(advisory.id) ??
      [...byId.values()].find((a) =>
        a.aliases.includes(advisory.id) || advisory.aliases.includes(a.id)
      );
    if (!known) {
      byId.set(advisory.id, { ...advisory, aliases: [...advisory.aliases] });
      continue;
    }
    known.severity ??= advisory.severity;
    known.summary ??= advisory.summary;
    known.fixedIn ??= advisory.fixedIn;
    known.cvss ??= advisory.cvss;
    known.knownExploited ??= advisory.knownExploited;
    known.published ??= advisory.published;
    for (const alias of [advisory.id, ...advisory.aliases]) {
      if (alias !== known.id && !known.aliases.includes(alias)) {
        known.aliases.push(alias);
      }
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Classify one pending bump from every configured source. */
export async function advisoriesForBump(
  input: {
    name: string;
    current: string;
    target: string;
    githubRepo?: { owner: string; repo: string };
  },
  providers: AdvisoryProviders,
  /** Advisories found elsewhere, such as in upstream release notes. */
  extra: { advisories: Advisory[]; sources: SourceNote[] } = {
    advisories: [],
    sources: [],
  },
): Promise<AdvisoryResult> {
  const osv = await osvFixedBetween(
    input.name,
    input.current,
    input.target,
    providers,
  );
  const sources = [...osv.notes, ...extra.sources];
  const lists = [osv.advisories, extra.advisories];
  if (input.githubRepo) {
    const ghsa = await ghsaFixedBetween(
      input.githubRepo.owner,
      input.githubRepo.repo,
      input.current,
      input.target,
      providers,
    );
    lists.push(ghsa.advisories);
    sources.push(ghsa.note);
  }
  const advisories = mergeAdvisories(lists);
  const status = advisories.length > 0
    ? "fixed"
    : osv.tracked
    ? "none-known"
    : "no-data";
  return { status, advisories, sources, tracked: osv.tracked };
}

/** What the scan reads from one recipe record. */
export interface RecipeContext {
  name: string;
  depends: string[];
  packages: { name: string }[];
  sources: { url: string }[];
}

/** An advisory result put in the context of the recipe it concerns. */
export interface ContextualResult extends AdvisoryResult {
  /** Advisories the bump fixes but the recipe already patches by CVE ID. */
  alreadyPatched: string[];
  /** The recipe ships only development packages, so consumers embed it. */
  embedded: boolean;
  /** Recipes that must be rebuilt for an embedded fix to reach users. */
  dependents: string[];
}

/** CVE IDs named in a recipe's source file names or URLs, upper-cased. */
export function patchedCves(sources: { url: string }[]): string[] {
  const found = new Set<string>();
  for (const source of sources) {
    for (const match of source.url.matchAll(/CVE-\d{4}-\d{4,}/gi)) {
      found.add(match[0].toUpperCase());
    }
  }
  return [...found].sort();
}

/**
 * Remove advisories the recipe already patches, and say when a fix cannot
 * reach users without rebuilding other recipes. A recipe that builds only
 * `-dev` packages, as expat and libevent do, is linked into its consumers at
 * their build time: there is no runtime package to update.
 */
export function applyRecipeContext(
  result: AdvisoryResult,
  recipe: RecipeContext | undefined,
  recipes: RecipeContext[],
): ContextualResult {
  const patched = new Set(recipe ? patchedCves(recipe.sources) : []);
  const alreadyPatched: string[] = [];
  const advisories = result.advisories.filter((advisory) => {
    const names = [advisory.id, ...advisory.aliases].map((id) =>
      id.toUpperCase()
    );
    if (!names.some((id) => patched.has(id))) return true;
    alreadyPatched.push(advisory.id);
    return false;
  });
  const status = advisories.length === 0 && result.status === "fixed"
    ? statusWithoutAdvisories(result)
    : result.status;
  const embedded = recipe !== undefined && recipe.packages.length > 0 &&
    recipe.packages.every((pkg) => pkg.name.endsWith("-dev"));
  const provided = new Set(recipe?.packages.map((pkg) => pkg.name) ?? []);
  const dependents = embedded
    ? recipes.filter((other) =>
      other.name !== recipe.name &&
      other.depends.some((dependency) => provided.has(dependency))
    ).map((other) => other.name).sort()
    : [];
  return {
    status,
    advisories,
    sources: result.sources,
    tracked: result.tracked,
    alreadyPatched: alreadyPatched.sort(),
    embedded,
    dependents,
  };
}

const CVE_ID = /^CVE-\d{4}-\d{4,}$/i;

/** The CVE ID an advisory is known by, if it has one. */
export function cveOf(advisory: Advisory): string | undefined {
  return [advisory.id, ...advisory.aliases].find((id) => CVE_ID.test(id))
    ?.toUpperCase();
}

/**
 * CVE IDs to look up, interleaved across recipes so a recipe with dozens of
 * advisories cannot use up the lookup limit before the others get any.
 */
export function idsToEnrich(results: AdvisoryResult[]): string[] {
  const needing = (result: AdvisoryResult) =>
    result.advisories.filter((a) =>
      a.severity === undefined || a.cvss === undefined
    );
  // Advisories found only in release notes come first: NVD's product and
  // version data is what decides whether they apply.
  const queue = (result: AdvisoryResult, notesOnly: boolean) =>
    needing(result).filter((a) => (a.source === "notes") === notesOnly)
      .flatMap((a) => cveOf(a) ?? []);
  const out: string[] = [];
  for (const notesOnly of [true, false]) {
    const queues = results.map((result) => queue(result, notesOnly));
    for (let i = 0; queues.some((q) => i < q.length); i++) {
      for (const q of queues) if (i < q.length) out.push(q[i]);
    }
  }
  return [...new Set(out)];
}

/** Fill in CVSS, severity (when a source gave none), publication date and
 * the known-exploited flag from NVD and CISA. */
export function applyEnrichment(
  advisories: Advisory[],
  enrichment: Enrichment,
): void {
  for (const advisory of advisories) {
    const cve = cveOf(advisory);
    if (!cve) continue;
    const outcome = enrichment.outcomes.get(cve);
    if (outcome?.score) {
      advisory.cvss ??= outcome.score.score;
      advisory.severity ??= outcome.score.severity;
    }
    if (outcome?.published) advisory.published ??= outcome.published;
    if (enrichment.kev) advisory.knownExploited = enrichment.kev.has(cve);
  }
}

/** Whether NVD's product name is this recipe: equal, or one extends the other with a dash. */
export function productMatches(product: string, names: string[]): boolean {
  const flat = (text: string) => text.toLowerCase().replace(/[-_.]/g, "");
  return names.some((name) => {
    const n = name.toLowerCase();
    const p = product.toLowerCase();
    return n === p || flat(n) === flat(p) || n.startsWith(p + "-") ||
      p.startsWith(n + "-");
  });
}

export interface NotesReview {
  advisories: Advisory[];
  /** Named in the notes, but NVD says the current version is not affected. */
  notAffected: string[];
  /** Named in the notes, but NVD lists them against another product. */
  otherProducts: { id: string; product: string }[];
}

/**
 * Drop advisories that came only from release notes when NVD shows they do
 * not apply: they concern another product, such as a library the project
 * bundles, or the current version is outside the affected ranges. Advisories
 * from OSV and GitHub are untouched, since those are keyed by package and
 * version already, and an advisory NVD has no usable data on stays listed.
 */
export function reviewNotesAdvisories(
  advisories: Advisory[],
  enrichment: Enrichment,
  recipe: { names: string[]; current: string },
): NotesReview {
  const kept: Advisory[] = [];
  const notAffected: string[] = [];
  const otherProducts: { id: string; product: string }[] = [];
  for (const advisory of advisories) {
    const cve = cveOf(advisory);
    const outcome = cve ? enrichment.outcomes.get(cve) : undefined;
    if (advisory.source !== "notes" || !outcome?.known) {
      kept.push(advisory);
      continue;
    }
    const products = outcome.products ?? [];
    if (
      products.length > 0 &&
      !products.some((product) => productMatches(product, recipe.names))
    ) {
      otherProducts.push({ id: advisory.id, product: products[0] });
    } else if (affectsVersion(outcome.ranges, recipe.current) === false) {
      notAffected.push(advisory.id);
    } else {
      kept.push(advisory);
    }
  }
  return {
    advisories: kept,
    notAffected: notAffected.sort(),
    otherProducts: otherProducts.sort((a, b) => a.id.localeCompare(b.id)),
  };
}
