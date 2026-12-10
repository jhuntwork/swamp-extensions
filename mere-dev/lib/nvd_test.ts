import { assertEquals, assertRejects } from "./assert_test.ts";
import {
  affectsVersion,
  enrichIds,
  fetchKev,
  type NvdProviders,
  parseNvd,
} from "./nvd.ts";

const entry = (
  version: string,
  score: number,
  severity: string,
  type = "Primary",
) => ({
  type,
  cvssData: { version, baseScore: score, baseSeverity: severity },
});

const nvd = (
  metrics: Record<string, unknown>,
  published = "2026-11-16T21:17:18.907",
) => ({
  totalResults: 1,
  vulnerabilities: [{ cve: { id: "CVE-2026-1", published, metrics } }],
});

Deno.test("parseNvd prefers newer CVSS versions and primary scores", () => {
  const both = parseNvd(nvd({
    cvssMetricV31: [entry("3.1", 8, "HIGH")],
    cvssMetricV40: [entry("4.0", 9.2, "CRITICAL")],
  }));
  assertEquals(both.score, {
    score: 9.2,
    severity: "critical",
    version: "4.0",
  });
  const primary = parseNvd(nvd({
    cvssMetricV31: [
      entry("3.1", 5, "MEDIUM", "Secondary"),
      entry("3.1", 7, "HIGH"),
    ],
  }));
  assertEquals(primary.score?.score, 7);
  assertEquals(
    parseNvd(nvd({ cvssMetricV31: [entry("3.1", 8, "HIGH")] })).published,
    "2026-11-16T21:17:18.907",
  );
});

Deno.test("parseNvd skips metrics without a CVSS score and reads CVSS 2 severity", () => {
  const ssvcOnly = parseNvd(
    nvd({ ssvcV203: [{ type: "Secondary", ssvcData: {} }] }),
  );
  assertEquals(ssvcOnly.known, true);
  assertEquals(ssvcOnly.score, undefined);
  const v2 = parseNvd(nvd({
    cvssMetricV2: [{
      type: "Primary",
      baseSeverity: "MEDIUM",
      cvssData: { version: "2.0", baseScore: 5 },
    }],
  }));
  assertEquals(v2.score, { score: 5, severity: "medium", version: "2.0" });
});

Deno.test("parseNvd reports an unknown ID as not known", () => {
  assertEquals(parseNvd({ totalResults: 0, vulnerabilities: [] }), {
    known: false,
  });
  assertEquals(parseNvd(null), { known: false });
});

function providers(
  responses: (url: string) => Response,
  extra: Partial<NvdProviders> = {},
): {
  p: NvdProviders;
  urls: string[];
  headers: Record<string, string>[];
  waits: number[];
} {
  const urls: string[] = [];
  const headers: Record<string, string>[] = [];
  const waits: number[] = [];
  let clock = 1_000_000;
  const p: NvdProviders = {
    fetcher: (input, init) => {
      urls.push(String(input));
      headers.push((init?.headers ?? {}) as Record<string, string>);
      return Promise.resolve(responses(String(input)));
    },
    signal: new AbortController().signal,
    sleep: (ms) => {
      waits.push(ms);
      clock += ms;
      return Promise.resolve();
    },
    now: () => clock,
    ...extra,
  };
  return { p, urls, headers, waits };
}

const kevResponse = () =>
  Response.json({ vulnerabilities: [{ cveID: "CVE-2026-0001" }] });
const nvdResponse = (url: string) =>
  url.includes("cveId=CVE-2026-9999")
    ? Response.json({ totalResults: 0, vulnerabilities: [] })
    : Response.json(nvd({ cvssMetricV31: [entry("3.1", 8, "HIGH")] }));
const route = (url: string) =>
  url.includes("cisa.gov") ? kevResponse() : nvdResponse(url);

Deno.test("fetchKev reads the catalog and refuses a redirect", async () => {
  const ok = providers(route);
  assertEquals([...await fetchKev(ok.p)], ["CVE-2026-0001"]);
  const redirect = providers(() =>
    new Response(null, {
      status: 302,
      headers: { location: "https://evil.example/" },
    })
  );
  await assertRejects(() => fetchKev(redirect.p), Error, "unexpected redirect");
});

Deno.test("enrichIds paces anonymous NVD requests under the rate limit", async () => {
  const { p, urls, waits } = providers(route);
  const result = await enrichIds(
    ["CVE-2026-0001", "CVE-2026-0002", "CVE-2026-0003"],
    p,
    10,
  );
  assertEquals(result.outcomes.size, 3);
  assertEquals(waits, [6_500, 6_500]);
  assertEquals(urls.filter((u) => u.includes("nvd.nist.gov")).length, 3);
  assertEquals(result.kev?.has("CVE-2026-0001"), true);
});

Deno.test("an NVD API key is sent and shortens the wait", async () => {
  const { p, headers, waits } = providers(route, { apiKey: "secret-key" });
  await enrichIds(["CVE-2026-0001", "CVE-2026-0002"], p, 10);
  assertEquals(waits, [700]);
  assertEquals(headers.some((h) => h.apiKey === "secret-key"), true);
  // The key never goes to CISA.
  assertEquals(headers[0].apiKey, undefined);
});

Deno.test("the lookup limit skips the rest and says so", async () => {
  const { p } = providers(route);
  const result = await enrichIds(
    ["CVE-2026-0001", "CVE-2026-0002", "CVE-2026-0003"],
    p,
    2,
  );
  assertEquals(result.skipped, ["CVE-2026-0003"]);
  assertEquals(result.notes.some((n) => n.includes("looked up 2 of 3")), true);
});

Deno.test("a rate-limit response stops the remaining lookups", async () => {
  let calls = 0;
  const { p } = providers((url) => {
    if (url.includes("cisa.gov")) return kevResponse();
    return ++calls === 2
      ? new Response("slow down", { status: 429 })
      : nvdResponse(url);
  });
  const result = await enrichIds(
    ["CVE-2026-0001", "CVE-2026-0002", "CVE-2026-0003"],
    p,
    10,
  );
  assertEquals([...result.outcomes.keys()], ["CVE-2026-0001"]);
  assertEquals(result.skipped, ["CVE-2026-0002", "CVE-2026-0003"]);
  assertEquals(calls, 2);
  assertEquals(result.notes.some((n) => n.includes("rate limited")), true);
});

Deno.test("a failing KEV catalog or one failing lookup does not stop the others", async () => {
  const { p } = providers((url) => {
    if (url.includes("cisa.gov")) return new Response("down", { status: 500 });
    return url.includes("0002")
      ? new Response("oops", { status: 500 })
      : nvdResponse(url);
  });
  const result = await enrichIds(
    ["CVE-2026-0001", "CVE-2026-0002", "CVE-2026-0003"],
    p,
    10,
  );
  assertEquals(result.kev, undefined);
  assertEquals([...result.outcomes.keys()], ["CVE-2026-0001", "CVE-2026-0003"]);
  assertEquals(result.notes.length, 2);
});

Deno.test("an unknown CVE is recorded as not known", async () => {
  const { p } = providers(route);
  const result = await enrichIds(["CVE-2026-9999"], p, 5);
  assertEquals(result.outcomes.get("CVE-2026-9999"), { known: false });
});

Deno.test("duplicate IDs are looked up once, case-insensitively", async () => {
  const { p, urls } = providers(route);
  await enrichIds(["cve-2026-0001", "CVE-2026-0001"], p, 5);
  assertEquals(urls.filter((u) => u.includes("nvd.nist.gov")).length, 1);
});

// Shapes taken from real NVD responses.
const gitRecord = {
  vulnerabilities: [{
    cve: {
      id: "CVE-2026-111760",
      affected: [{
        source: "security-advisories@github.com",
        affectedData: [{
          vendor: "git",
          product: "git",
          versions: [
            { version: "< 2.50.2", status: "affected" },
            { version: ">= 2.51.0, < 2.51.3", status: "affected" },
            { version: ">= 2.53.0, < 2.53.1", status: "affected" },
          ],
        }],
      }],
    },
  }],
};

const libssh2Record = {
  vulnerabilities: [{
    cve: {
      id: "CVE-2026-55200",
      affected: [{
        affectedData: [{
          vendor: "libssh2",
          product: "libssh2",
          defaultStatus: "unaffected",
          versions: [
            { version: "1.11.1", versionType: "semver", status: "affected" },
            {
              version: "1c3f1b7da588f2652260285529ec3c1f1125eb4e",
              lessThan: "97acf3dfda80c91c3a8c9f2372546301d4a1a7a8",
              versionType: "git",
              status: "affected",
            },
          ],
        }],
      }],
    },
  }],
};

const rsyncRecord = {
  vulnerabilities: [{
    cve: {
      id: "CVE-2026-43618",
      configurations: [{
        nodes: [{
          cpeMatch: [{
            vulnerable: true,
            criteria: "cpe:2.3:a:samba:rsync:*:*:*:*:*:*:*:*",
            versionEndExcluding: "3.4.3",
          }],
        }],
      }],
    },
  }],
};

Deno.test("parseNvd reads the product and the affected ranges from the CNA data", () => {
  const git = parseNvd(gitRecord);
  assertEquals(git.products, ["git"]);
  assertEquals(git.ranges, [
    { upper: "2.50.2", upperInclusive: false },
    {
      lower: "2.51.0",
      lowerInclusive: true,
      upper: "2.51.3",
      upperInclusive: false,
    },
    {
      lower: "2.53.0",
      lowerInclusive: true,
      upper: "2.53.1",
      upperInclusive: false,
    },
  ]);
});

Deno.test("parseNvd ignores git commit ranges and keeps an exact version", () => {
  const record = parseNvd(libssh2Record);
  assertEquals(record.products, ["libssh2"]);
  assertEquals(record.ranges, [
    {
      lower: "1.11.1",
      lowerInclusive: true,
      upper: "1.11.1",
      upperInclusive: true,
    },
  ]);
});

Deno.test("parseNvd reads the product and range from a CPE configuration", () => {
  const record = parseNvd(rsyncRecord);
  assertEquals(record.products, ["rsync"]);
  assertEquals(record.ranges, [{ upper: "3.4.3", upperInclusive: false }]);
});

Deno.test("parseNvd leaves out ranges it cannot express", () => {
  const record = parseNvd({
    vulnerabilities: [{
      cve: {
        affected: [{
          affectedData: [{
            product: "thing",
            versions: [
              { version: "unspecified", status: "affected" },
              { version: "all versions", status: "affected" },
              { version: "1.0", lessThan: "unspecified", status: "affected" },
              { version: "1.0", status: "unaffected" },
            ],
          }],
        }],
      },
    }],
  });
  assertEquals(record.products, ["thing"]);
  assertEquals(record.ranges, undefined);
});

Deno.test("affectsVersion answers from the ranges and says when it cannot", () => {
  const ranges = parseNvd(gitRecord).ranges;
  assertEquals(affectsVersion(ranges, "2.53.0"), true);
  assertEquals(affectsVersion(ranges, "2.50.1"), true);
  assertEquals(affectsVersion(ranges, "2.53.1"), false);
  assertEquals(affectsVersion(ranges, "2.54.0"), false);
  assertEquals(affectsVersion(undefined, "2.53.1"), undefined);
  assertEquals(affectsVersion([], "2.53.1"), undefined);
  assertEquals(
    affectsVersion([{ upper: "3.4.3", upperInclusive: false }], "3.4.1"),
    true,
  );
  assertEquals(
    affectsVersion([{ upper: "3.4.3", upperInclusive: false }], "3.4.3"),
    false,
  );
  assertEquals(
    affectsVersion([{ lower: "1.0", lowerInclusive: false }], "1.0"),
    false,
  );
});
