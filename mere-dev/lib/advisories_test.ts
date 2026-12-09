import { assertEquals } from "./assert_test.ts";
import {
  advisoriesForBump,
  type AdvisoryProviders,
  canonicalId,
  mergeAdvisories,
  patchedVersions,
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
