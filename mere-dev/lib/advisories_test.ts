import { assertEquals } from "./assert_test.ts";
import {
  advisoriesForBump,
  type Advisory,
  type AdvisoryProviders,
  type AdvisoryResult,
  applyRecipeContext,
  canonicalId,
  ecosystemVersion,
  mergeAdvisories,
  patchedCves,
  patchedVersions,
  type RecipeContext,
} from "./advisories.ts";

type Vuln = { id: string; aliases?: string[]; summary?: string };

/** OSV answers by `${ecosystem}|${package}|${version}`; GitHub by repo. */
function fakeFetch(
  osv: Record<string, Vuln[]>,
  github: Record<string, unknown[] | number> = {},
  calls: string[] = [],
): typeof fetch {
  return (input, init) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("/v1/query")) {
      const body = JSON.parse(String(init?.body));
      const key = `${body.package.ecosystem}|${body.package.name}|${
        body.version ?? ""
      }`;
      return Promise.resolve(Response.json({ vulns: osv[key] ?? [] }));
    }
    const repo = /repos\/([^/]+\/[^/]+)\//.exec(url)![1];
    const reply = github[repo];
    if (typeof reply === "number") {
      return Promise.resolve(new Response("no", { status: reply }));
    }
    return Promise.resolve(Response.json(reply ?? []));
  };
}

function providers(
  fetcher: typeof fetch,
  extra: Partial<AdvisoryProviders> = {},
): AdvisoryProviders {
  return {
    fetcher,
    signal: new AbortController().signal,
    ecosystems: ["Alpine:v3.23"],
    nameAliases: {},
    ...extra,
  };
}

Deno.test("canonicalId prefers a CVE from the ID or its aliases", () => {
  assertEquals(canonicalId({ id: "ALPINE-CVE-2025-1" }), "CVE-2025-1");
  assertEquals(
    canonicalId({ id: "DEBIAN-CVE-2025-2", aliases: ["CVE-2025-2"] }),
    "CVE-2025-2",
  );
  assertEquals(
    canonicalId({ id: "GHSA-aaaa", aliases: ["CVE-2024-9"] }),
    "CVE-2024-9",
  );
  assertEquals(canonicalId({ id: "OSV-2024-1" }), "OSV-2024-1");
});

Deno.test("patchedVersions reads GitHub's free-form patched_versions", () => {
  assertEquals(patchedVersions(">= 1.2.3, 2.0.1"), ["1.2.3", "2.0.1"]);
  assertEquals(patchedVersions("2.1.13, 2.2.2-alpha"), [
    "2.1.13",
    "2.2.2-alpha",
  ]);
  assertEquals(patchedVersions("none"), []);
  assertEquals(patchedVersions(null), []);
});

Deno.test("advisories fixed by the bump are those affecting only the current version", async () => {
  const f = fakeFetch({
    "Alpine:v3.23|vim|1.0": [
      { id: "ALPINE-CVE-2026-1", summary: "overflow" },
      { id: "ALPINE-CVE-2026-2" },
    ],
    "Alpine:v3.23|vim|1.1": [{ id: "ALPINE-CVE-2026-2" }],
  });
  const result = await advisoriesForBump(
    { name: "vim", current: "1.0", target: "1.1" },
    providers(f),
  );
  assertEquals(result.status, "fixed");
  assertEquals(result.advisories.map((a) => a.id), ["CVE-2026-1"]);
  assertEquals(result.advisories[0].summary, "overflow");
  assertEquals(result.advisories[0].source, "osv");
});

Deno.test("a tracked package with nothing affecting it is none-known", async () => {
  const f = fakeFetch({ "Alpine:v3.23|curl|": [{ id: "ALPINE-CVE-2020-1" }] });
  const result = await advisoriesForBump(
    { name: "curl", current: "8.0", target: "8.1" },
    providers(f),
  );
  assertEquals(result.status, "none-known");
  assertEquals(result.advisories, []);
});

Deno.test("an untracked package is no-data, not none-known", async () => {
  const result = await advisoriesForBump(
    { name: "libdrm", current: "2.4.1", target: "2.4.2" },
    providers(fakeFetch({})),
  );
  assertEquals(result.status, "no-data");
});

Deno.test("name aliases map a recipe to the ecosystem's package name", async () => {
  const f = fakeFetch({
    "Alpine:v3.23|lua5.4|5.4.7": [{ id: "ALPINE-CVE-2026-5" }],
  });
  const result = await advisoriesForBump(
    { name: "lua", current: "5.4.7", target: "5.4.9" },
    providers(f, { nameAliases: { lua: "lua5.4" } }),
  );
  assertEquals(result.advisories.map((a) => a.id), ["CVE-2026-5"]);
});

Deno.test("GitHub advisories count only when the fix is after current and by target", async () => {
  const github = {
    "o/r": [
      {
        ghsa_id: "GHSA-in",
        cve_id: "CVE-2026-7",
        severity: "high",
        vulnerabilities: [{ patched_versions: "2.1.13, 2.2.2-alpha" }],
      },
      { ghsa_id: "GHSA-old", vulnerabilities: [{ patched_versions: "2.0.0" }] },
      {
        ghsa_id: "GHSA-future",
        vulnerabilities: [{ patched_versions: "3.0.0" }],
      },
      { ghsa_id: "GHSA-open", vulnerabilities: [{ patched_versions: null }] },
      {
        ghsa_id: "GHSA-withdrawn",
        withdrawn_at: "2026-01-01T00:00:00Z",
        vulnerabilities: [{ patched_versions: "2.1.13" }],
      },
    ],
  };
  const result = await advisoriesForBump(
    {
      name: "x",
      current: "2.1.12",
      target: "2.1.13",
      githubRepo: { owner: "o", repo: "r" },
    },
    providers(fakeFetch({}, github)),
  );
  assertEquals(result.status, "fixed");
  assertEquals(result.advisories.map((a) => [a.id, a.fixedIn, a.severity]), [
    ["CVE-2026-7", "2.1.13", "high"],
  ]);
  assertEquals(result.advisories[0].aliases, ["GHSA-in"]);
});

Deno.test("sources that fail are recorded and do not hide the others", async () => {
  const f = fakeFetch(
    { "Alpine:v3.23|git|2.0": [{ id: "ALPINE-CVE-2026-9" }] },
    { "o/r": 500 },
  );
  const result = await advisoriesForBump(
    {
      name: "git",
      current: "2.0",
      target: "2.1",
      githubRepo: { owner: "o", repo: "r" },
    },
    providers(f),
  );
  assertEquals(result.status, "fixed");
  const ghsa = result.sources.find((s) => s.source === "ghsa")!;
  assertEquals(ghsa.ok, false);
  assertEquals(ghsa.note, "HTTP 500 from api.github.com");
});

Deno.test("a CVE reported by OSV and GitHub is merged into one advisory", () => {
  const merged = mergeAdvisories([
    [{
      id: "CVE-2026-1",
      aliases: ["ALPINE-CVE-2026-1"],
      source: "osv",
      summary: "s",
    }],
    [{
      id: "CVE-2026-1",
      aliases: ["GHSA-x"],
      source: "ghsa",
      severity: "high",
      fixedIn: "1.2",
    }],
  ]);
  assertEquals(merged.length, 1);
  assertEquals(merged[0].severity, "high");
  assertEquals(merged[0].fixedIn, "1.2");
  assertEquals(merged[0].summary, "s");
  assertEquals(merged[0].aliases, ["ALPINE-CVE-2026-1", "GHSA-x"]);
});

Deno.test("Debian is queried with a revision so fixes uploaded as -1 count as fixed", async () => {
  assertEquals(ecosystemVersion("Debian:13", "2.4.1"), "2.4.1-1");
  assertEquals(ecosystemVersion("Alpine:v3.23", "2.4.1"), "2.4.1");
  const f = fakeFetch({
    "Debian:13|libpcap|1.10.5": [{ id: "DEBIAN-CVE-2025-1" }],
    "Debian:13|libpcap|1.10.5-1": [],
  });
  const result = await advisoriesForBump(
    { name: "libpcap", current: "1.10.5", target: "1.10.7" },
    providers(f, { ecosystems: ["Debian:13"] }),
  );
  assertEquals(result.advisories, []);
});

Deno.test("a source with more results than the page cap fails instead of truncating", async () => {
  const endless: typeof fetch = () =>
    Promise.resolve(Response.json({ vulns: [], next_page_token: "more" }));
  const result = await advisoriesForBump(
    { name: "big", current: "1", target: "2" },
    providers(endless),
  );
  assertEquals(result.status, "no-data");
  assertEquals(result.sources[0].ok, false);
  assertEquals(result.sources[0].note, "more than 20 pages of results for big");
});

Deno.test("GitHub advisories are read across pages by following the Link header", async () => {
  const item = (id: string) => ({
    ghsa_id: id,
    vulnerabilities: [{ patched_versions: "2.0" }],
  });
  const fetcher: typeof fetch = (input) => {
    const url = String(input);
    if (url.includes("/v1/query")) return Promise.resolve(Response.json({}));
    return Promise.resolve(
      url.includes("after=c1")
        ? Response.json([item("GHSA-b")])
        : Response.json([item("GHSA-a")], {
          headers: {
            link:
              '<https://api.github.com/repos/o/r/security-advisories?after=c1>; rel="next"',
          },
        }),
    );
  };
  const result = await advisoriesForBump(
    {
      name: "x",
      current: "1.0",
      target: "2.0",
      githubRepo: { owner: "o", repo: "r" },
    },
    providers(fetcher),
  );
  assertEquals(result.advisories.map((a) => a.id), ["GHSA-a", "GHSA-b"]);
});

Deno.test("a repeating Link cursor hits the page cap and fails the source", async () => {
  const fetcher: typeof fetch = (input) =>
    Promise.resolve(
      String(input).includes("/v1/query")
        ? Response.json({})
        : Response.json([], {
          headers: {
            link:
              '<https://api.github.com/repos/o/r/security-advisories?after=c>; rel="next"',
          },
        }),
    );
  const result = await advisoriesForBump(
    {
      name: "x",
      current: "1.0",
      target: "2.0",
      githubRepo: { owner: "o", repo: "r" },
    },
    providers(fetcher),
  );
  const ghsa = result.sources.find((s) => s.source === "ghsa")!;
  assertEquals(ghsa.ok, false);
  assertEquals(ghsa.note, "more than 10 pages of advisories");
});

Deno.test("a Link to another host is not followed, so the token stays on GitHub", async () => {
  const urls: string[] = [];
  const fetcher: typeof fetch = (input) => {
    const url = String(input);
    urls.push(url);
    return Promise.resolve(
      url.includes("/v1/query") ? Response.json({}) : Response.json([], {
        headers: { link: '<https://evil.example/next>; rel="next"' },
      }),
    );
  };
  const result = await advisoriesForBump(
    {
      name: "x",
      current: "1.0",
      target: "2.0",
      githubRepo: { owner: "o", repo: "r" },
    },
    providers(fetcher, { githubToken: "secret" }),
  );
  const ghsa = result.sources.find((s) => s.source === "ghsa")!;
  assertEquals(ghsa.ok, false);
  assertEquals(ghsa.note, "pagination link leaves the GitHub API host");
  assertEquals(urls.some((u) => u.includes("evil.example")), false);
});

Deno.test("OSV results are read across pages with the page token", async () => {
  const tokens: (string | undefined)[] = [];
  const fetcher: typeof fetch = (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.version === "2") return Promise.resolve(Response.json({}));
    tokens.push(body.page_token);
    return Promise.resolve(
      body.page_token
        ? Response.json({ vulns: [{ id: "ALPINE-CVE-2026-2" }] })
        : Response.json({
          vulns: [{ id: "ALPINE-CVE-2026-1" }],
          next_page_token: "p2",
        }),
    );
  };
  const result = await advisoriesForBump(
    { name: "x", current: "1", target: "2" },
    providers(fetcher),
  );
  assertEquals(tokens, [undefined, "p2"]);
  assertEquals(result.advisories.map((a) => a.id), [
    "CVE-2026-1",
    "CVE-2026-2",
  ]);
});

const recipe = (
  name: string,
  packages: string[],
  depends: string[] = [],
  sources: string[] = [],
): RecipeContext => ({
  name,
  depends,
  packages: packages.map((pkg) => ({ name: pkg })),
  sources: sources.map((url) => ({ url })),
});

const advisory = (id: string, aliases: string[] = []) => ({
  id,
  aliases,
  source: "osv" as const,
});

const fixed = (...ids: string[]): AdvisoryResult => ({
  status: "fixed",
  advisories: ids.map((id) => advisory(id)),
  sources: [],
  tracked: true,
});

Deno.test("patchedCves reads CVE IDs from source names and URLs, case-insensitively", () => {
  assertEquals(
    patchedCves([
      { url: "CVE-2024-58251-netstat-sanitize.patch" },
      { url: "https://example.org/fix-cve-2023-42366-awk.patch" },
      { url: "CVE-2024-58251-again.patch" },
      { url: "https://example.org/busybox-1.37.0.tar.bz2" },
    ]),
    ["CVE-2023-42366", "CVE-2024-58251"],
  );
});

Deno.test("advisories the recipe already patches are reported apart and not counted", () => {
  const busybox = recipe("busybox", ["busybox"], [], [
    "https://busybox.net/busybox-1.37.0.tar.bz2",
    "CVE-2024-58251-netstat-sanitize.patch",
  ]);
  const result = applyRecipeContext(
    fixed("CVE-2024-58251", "CVE-2025-46394"),
    busybox,
    [busybox],
  );
  assertEquals(result.status, "fixed");
  assertEquals(result.advisories.map((a) => a.id), ["CVE-2025-46394"]);
  assertEquals(result.alreadyPatched, ["CVE-2024-58251"]);
});

Deno.test("when the recipe patches everything the bump fixes, nothing is left to fix", () => {
  const busybox = recipe("busybox", ["busybox"], [], ["CVE-2024-58251.patch"]);
  const result = applyRecipeContext(fixed("CVE-2024-58251"), busybox, [
    busybox,
  ]);
  assertEquals(result.status, "none-known");
  assertEquals(result.advisories, []);
  assertEquals(result.alreadyPatched, ["CVE-2024-58251"]);
});

Deno.test("a patched CVE is matched through an advisory's aliases too", () => {
  const library = recipe("lib", ["lib"], [], ["CVE-2026-1001-fix.patch"]);
  const result = applyRecipeContext(
    {
      status: "fixed",
      advisories: [advisory("GHSA-aaaa-bbbb-cccc", ["CVE-2026-1001"])],
      sources: [],
    },
    library,
    [library],
  );
  assertEquals(result.advisories, []);
  assertEquals(result.alreadyPatched, ["GHSA-aaaa-bbbb-cccc"]);
});

Deno.test("a no-data result stays no-data", () => {
  const result = applyRecipeContext(
    { status: "no-data", advisories: [], sources: [] },
    recipe("x", ["x"]),
    [],
  );
  assertEquals(result.status, "no-data");
});

Deno.test("a recipe that ships only -dev packages is embedded, with its dependents", () => {
  const expat = recipe("expat", ["expat-dev"]);
  const recipes = [
    expat,
    recipe("dbus", ["dbus", "libdbus"], ["expat-dev", "llvm"]),
    recipe("fontconfig", ["fontconfig"], ["expat-dev"]),
    recipe("zlib", ["zlib"], ["llvm"]),
  ];
  const result = applyRecipeContext(fixed("CVE-2026-2"), expat, recipes);
  assertEquals(result.embedded, true);
  assertEquals(result.dependents, ["dbus", "fontconfig"]);
});

Deno.test("a recipe with a runtime package is not embedded", () => {
  const pcre2 = recipe("pcre2", ["pcre2", "pcre2-dev"]);
  const result = applyRecipeContext(fixed("CVE-2026-3"), pcre2, [
    pcre2,
    recipe("glib", ["glib"], ["pcre2-dev"]),
  ]);
  assertEquals(result.embedded, false);
  assertEquals(result.dependents, []);
});

Deno.test("without a recipe record nothing is filtered and nothing is embedded", () => {
  const result = applyRecipeContext(fixed("CVE-2026-4"), undefined, []);
  assertEquals(result.advisories.map((a) => a.id), ["CVE-2026-4"]);
  assertEquals(result.alreadyPatched, []);
  assertEquals(result.embedded, false);
});

Deno.test("cveOf finds the CVE among an advisory's IDs", async () => {
  const { cveOf } = await import("./advisories.ts");
  assertEquals(
    cveOf(advisory("GHSA-aaaa-bbbb-cccc", ["cve-2026-1001"])),
    "CVE-2026-1001",
  );
  assertEquals(cveOf(advisory("GHSA-aaaa-bbbb-cccc")), undefined);
});

Deno.test("idsToEnrich interleaves recipes and skips advisories that already have a score", async () => {
  const { idsToEnrich } = await import("./advisories.ts");
  const scored = { ...advisory("CVE-2026-1099"), severity: "high", cvss: 7 };
  const ids = idsToEnrich([
    fixed("CVE-2026-1001", "CVE-2026-1002", "CVE-2026-1003"),
    {
      ...fixed("CVE-2026-2001"),
      advisories: [advisory("CVE-2026-2001"), scored],
    },
    fixed("CVE-2026-3001", "CVE-2026-1001"),
  ]);
  assertEquals(ids, [
    "CVE-2026-1001",
    "CVE-2026-2001",
    "CVE-2026-3001",
    "CVE-2026-1002",
    "CVE-2026-1003",
  ]);
});

Deno.test("applyEnrichment adds CVSS and exploited status and keeps a severity a source gave", async () => {
  const { applyEnrichment } = await import("./advisories.ts");
  const list: Advisory[] = [
    advisory("CVE-2026-1001"),
    { ...advisory("CVE-2026-1002"), severity: "medium" },
    advisory("CVE-2026-1003"),
    advisory("GHSA-aaaa-bbbb-cccc"),
  ];
  applyEnrichment(list, {
    outcomes: new Map([
      ["CVE-2026-1001", {
        known: true,
        published: "2026-11-16T00:00:00",
        score: { score: 8, severity: "high", version: "3.1" },
      }],
      ["CVE-2026-1002", {
        known: true,
        score: { score: 9.8, severity: "critical", version: "3.1" },
      }],
      ["CVE-2026-1003", { known: false }],
    ]),
    kev: new Set(["CVE-2026-1002"]),
    skipped: [],
    notes: [],
  });
  assertEquals(list[0].cvss, 8);
  assertEquals(list[0].severity, "high");
  assertEquals(list[0].published, "2026-11-16T00:00:00");
  assertEquals(list[0].knownExploited, false);
  assertEquals(list[1].severity, "medium");
  assertEquals(list[1].cvss, 9.8);
  assertEquals(list[1].knownExploited, true);
  assertEquals(list[2].cvss, undefined);
  assertEquals(list[3].cvss, undefined);
  assertEquals(list[3].knownExploited, undefined);
});

Deno.test("applyEnrichment leaves knownExploited unset when the catalog could not be read", async () => {
  const { applyEnrichment } = await import("./advisories.ts");
  const list: Advisory[] = [advisory("CVE-2026-1001")];
  applyEnrichment(list, {
    outcomes: new Map(),
    skipped: [],
    notes: ["cisa-kev: down"],
  });
  assertEquals(list[0].knownExploited, undefined);
});

Deno.test("the same CVE from OSV and release notes merges, whichever names it first", () => {
  const merged = mergeAdvisories([
    [{
      id: "GHSA-aaaa-bbbb-cccc",
      aliases: [],
      source: "notes",
      fixedIn: "1.1",
    }],
    [{
      id: "CVE-2026-1001",
      aliases: ["GHSA-aaaa-bbbb-cccc"],
      source: "osv",
      severity: "high",
    }],
  ]);
  assertEquals(merged.length, 1);
  assertEquals(merged[0].fixedIn, "1.1");
  assertEquals(merged[0].severity, "high");
});

Deno.test("advisories found in release notes make a bump fixed even when OSV knows nothing", async () => {
  const result = await advisoriesForBump(
    { name: "git", current: "2.53.0", target: "2.53.1" },
    providers(fakeFetch({})),
    {
      advisories: [{
        id: "CVE-2026-111760",
        aliases: [],
        source: "notes",
        fixedIn: "2.53.1",
      }],
      sources: [{ source: "notes", ok: true, note: "1 ID in 1 file" }],
    },
  );
  assertEquals(result.status, "fixed");
  assertEquals(result.advisories.map((a) => a.id), ["CVE-2026-111760"]);
  assertEquals(result.sources.some((s) => s.source === "notes"), true);
});

Deno.test("productMatches accepts the recipe's own product and its dash-extended names", async () => {
  const { productMatches } = await import("./advisories.ts");
  assertEquals(productMatches("openssh", ["openssh-client"]), true);
  assertEquals(productMatches("gdk-pixbuf", ["gdk-pixbuf"]), true);
  assertEquals(productMatches("gdk_pixbuf", ["gdk-pixbuf"]), true);
  assertEquals(productMatches("Git", ["git"]), true);
  assertEquals(productMatches("libssh2", ["nmap"]), false);
  assertEquals(productMatches("pcre", ["pcre2"]), false);
  assertEquals(productMatches("rsync", ["rsync", "something"]), true);
});

const notesAdvisory = (id: string): Advisory => ({
  id,
  aliases: [],
  source: "notes",
});

const outcomeFor = (
  entries: Record<
    string,
    {
      products?: string[];
      ranges?: {
        lower?: string;
        lowerInclusive?: boolean;
        upper?: string;
        upperInclusive?: boolean;
      }[];
    }
  >,
) => ({
  outcomes: new Map(
    Object.entries(entries).map(([id, e]) => [id, { known: true, ...e }]),
  ),
  skipped: [] as string[],
  notes: [] as string[],
});

Deno.test("a notes advisory NVD lists against another product is set aside", async () => {
  const { reviewNotesAdvisories } = await import("./advisories.ts");
  const review = reviewNotesAdvisories(
    [notesAdvisory("CVE-2026-55200"), notesAdvisory("CVE-2026-9001")],
    outcomeFor({
      "CVE-2026-55200": { products: ["libssh2"] },
      "CVE-2026-9001": { products: ["nmap"] },
    }),
    { names: ["nmap"], current: "7.95" },
  );
  assertEquals(review.advisories.map((a) => a.id), ["CVE-2026-9001"]);
  assertEquals(review.otherProducts, [{
    id: "CVE-2026-55200",
    product: "libssh2",
  }]);
});

Deno.test("a notes advisory whose affected range excludes the current version is set aside", async () => {
  const { reviewNotesAdvisories } = await import("./advisories.ts");
  const review = reviewNotesAdvisories(
    [notesAdvisory("CVE-2026-111760"), notesAdvisory("CVE-2026-120001")],
    outcomeFor({
      "CVE-2026-111760": {
        products: ["git"],
        ranges: [{
          lower: "2.53.0",
          lowerInclusive: true,
          upper: "2.53.1",
          upperInclusive: false,
        }],
      },
      "CVE-2026-120001": {
        products: ["git"],
        ranges: [{
          lower: "2.54.0",
          lowerInclusive: true,
          upper: "2.54.1",
          upperInclusive: false,
        }],
      },
    }),
    { names: ["git"], current: "2.54.0" },
  );
  assertEquals(review.notAffected, ["CVE-2026-111760"]);
  assertEquals(review.advisories.map((a) => a.id), ["CVE-2026-120001"]);
});

Deno.test("an advisory is kept when NVD cannot settle it", async () => {
  const { reviewNotesAdvisories } = await import("./advisories.ts");
  const review = reviewNotesAdvisories(
    [
      notesAdvisory("CVE-2026-8001"),
      notesAdvisory("CVE-2026-8002"),
      notesAdvisory("GHSA-aaaa-bbbb-cccc"),
      { ...advisory("CVE-2026-8003"), source: "osv" as const },
    ],
    {
      outcomes: new Map([
        ["CVE-2026-8001", { known: false }],
        ["CVE-2026-8002", { known: true }],
        ["CVE-2026-8003", { known: true, products: ["unrelated"] }],
      ]),
      skipped: [],
      notes: [],
    },
    { names: ["thing"], current: "1.0" },
  );
  assertEquals(review.advisories.length, 4);
  assertEquals(review.otherProducts, []);
  assertEquals(review.notAffected, []);
});

Deno.test("idsToEnrich looks up the advisories that need review before the others", async () => {
  const { idsToEnrich } = await import("./advisories.ts");
  const ids = idsToEnrich([
    fixed("CVE-2026-1001", "CVE-2026-1002"),
    {
      status: "fixed",
      advisories: [notesAdvisory("CVE-2026-2001")],
      sources: [],
    },
  ]);
  assertEquals(ids, ["CVE-2026-2001", "CVE-2026-1001", "CVE-2026-1002"]);
});
