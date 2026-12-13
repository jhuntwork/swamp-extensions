import { assertEquals, assertRejects } from "./lib/assert_test.ts";
import { join } from "node:path";
import { currentRecipeRecords, downloadArtifact, model } from "./source.ts";

Deno.test("source hashes streamed bytes and stores the exact artifact", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const fetcher: typeof fetch = () =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("a"));
              controller.enqueue(new TextEncoder().encode("bc"));
              controller.close();
            },
          }),
        ),
      );
    const result = await downloadArtifact(
      "https://example.org/source",
      dir,
      new AbortController().signal,
      fetcher,
    );
    assertEquals(
      result.blake3,
      "6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85",
    );
    assertEquals(result.bytes, 3);
    assertEquals(await Deno.readTextFile(result.path), "abc");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("source removes partial downloads on a stream failure", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const fetcher: typeof fetch = () =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error("broken stream"));
            },
          }),
        ),
      );
    await assertRejects(
      () =>
        downloadArtifact(
          "https://example.org/source",
          dir,
          new AbortController().signal,
          fetcher,
        ),
      Error,
      "broken stream",
    );
    const entries = [];
    for await (const entry of Deno.readDir(dir)) entries.push(entry.name);
    assertEquals(entries, ["by-url"]);
    for await (const entry of Deno.readDir(`${dir}/by-url`)) {
      throw new Error(`unexpected cache entry ${entry.name}`);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("source refuses insecure URLs before any fetch", async () => {
  await assertRejects(
    () =>
      downloadArtifact(
        "http://example.org/source",
        "/unused",
        new AbortController().signal,
      ),
    Error,
    "HTTPS",
  );
});

Deno.test("source follows HTTPS redirects and refuses downgrade", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const fetcher: typeof fetch = (input) => {
      const url = String(input);
      if (url === "https://example.org/a") {
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: "https://cdn.example.org/b" },
          }),
        );
      }
      if (url === "https://cdn.example.org/b") {
        return Promise.resolve(new Response("abc"));
      }
      return Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { location: "http://evil.example.org/c" },
        }),
      );
    };
    const signal = new AbortController().signal;
    const result = await downloadArtifact(
      "https://example.org/a",
      dir,
      signal,
      fetcher,
    );
    assertEquals(result.resolvedUrl, "https://cdn.example.org/b");
    assertEquals(result.bytes, 3);
    await assertRejects(
      () => downloadArtifact("https://example.org/z", dir, signal, fetcher),
      Error,
      "HTTPS",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("source reuses a verified cache and re-downloads a corrupted one", async () => {
  const dir = await Deno.makeTempDir();
  try {
    let calls = 0;
    const fetcher: typeof fetch = () => {
      calls++;
      return Promise.resolve(new Response("abc"));
    };
    const signal = new AbortController().signal;
    const url = "https://example.org/source";
    const first = await downloadArtifact(url, dir, signal, fetcher);
    assertEquals(first.cached, false);
    const second = await downloadArtifact(url, dir, signal, fetcher);
    assertEquals(second.cached, true);
    assertEquals(second.blake3, first.blake3);
    assertEquals(calls, 1);
    await Deno.writeTextFile(first.path, "tampered");
    const third = await downloadArtifact(url, dir, signal, fetcher);
    assertEquals(third.cached, false);
    assertEquals(await Deno.readTextFile(third.path), "abc");
    assertEquals(calls, 2);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("scanAdvisories writes one advisory per pending bump and skips current recipes", async () => {
  const upstream = (
    name: string,
    current: string,
    latest: string,
    url = "",
  ) => ({
    attributes: {
      name,
      currentVersion: current,
      latestVersion: latest,
      latestInSeries: latest,
      isNewer: current !== latest,
      provider: "github",
      candidateUrl: url,
      checkedAt: "2026-12-09T00:00:00Z",
      durationMs: 1,
      schemaVersion: 1,
    },
  });
  const written: Record<string, Record<string, unknown>> = {};
  const fetcher: typeof fetch = (input, init) => {
    if (String(input).includes("/v1/query")) {
      const body = JSON.parse(String(init?.body));
      const hit = body.package.name === "vim" && body.version === "1.0";
      return Promise.resolve(Response.json({
        vulns: hit || (body.package.name === "curl" && !body.version)
          ? [{ id: "ALPINE-CVE-2026-1" }]
          : [],
      }));
    }
    return Promise.resolve(Response.json([]));
  };
  const context = {
    signal: new AbortController().signal,
    globalArgs: { githubToken: "t", anityaBaseUrl: "https://example.org" },
    fetcher,
    readModelData: () =>
      Promise.resolve([
        upstream("vim", "1.0", "1.1"),
        upstream("curl", "8.0", "8.1"),
        upstream("libdrm", "2.4.1", "2.4.2"),
        upstream("same", "3.0", "3.0"),
      ]),
    writeResource: (
      _spec: string,
      name: string,
      data: Record<string, unknown>,
    ) => {
      written[name] = data;
      return Promise.resolve({ name });
    },
  };
  // deno-lint-ignore no-explicit-any
  const method = (model.methods as any).scanAdvisories;
  const args = method.arguments.parse({
    ecosystems: ["Alpine:v3.23"],
    enrich: false,
  });
  const result = await method.execute(args, context);
  assertEquals(result.dataHandles.length, 3);
  assertEquals(Object.keys(written).sort(), [
    "advisory-curl",
    "advisory-libdrm",
    "advisory-vim",
  ]);
  assertEquals(written["advisory-vim"].status, "fixed");
  assertEquals(written["advisory-curl"].status, "none-known");
  assertEquals(written["advisory-libdrm"].status, "no-data");
});

Deno.test("scanAdvisories fails when the upstream binding has no data", async () => {
  // deno-lint-ignore no-explicit-any
  const method = (model.methods as any).scanAdvisories;
  await assertRejects(
    () =>
      method.execute(method.arguments.parse({}), {
        signal: new AbortController().signal,
        globalArgs: { githubToken: "t", anityaBaseUrl: "https://example.org" },
        readModelData: () => Promise.resolve([]),
        writeResource: () => Promise.reject(new Error("unexpected")),
      }),
    Error,
    "run its scanLatest first",
  );
});

Deno.test("scanAdvisories reports patched advisories and embedded recipes from the recipe binding", async () => {
  const upstream = (name: string, current: string, latest: string) => ({
    attributes: {
      name,
      currentVersion: current,
      latestVersion: latest,
      latestInSeries: latest,
      isNewer: true,
      provider: "github",
      candidateUrl: "",
      checkedAt: "2026-12-09T00:00:00Z",
      durationMs: 1,
      schemaVersion: 1,
    },
  });
  const recipe = (
    name: string,
    packages: string[],
    depends: string[],
    sources: string[],
  ) => ({
    attributes: {
      name,
      depends,
      packages: packages.map((pkg) => ({ name: pkg })),
      sources: sources.map((url) => ({ url })),
    },
  });
  const written: Record<string, Record<string, unknown>> = {};
  const fetcher: typeof fetch = (input, init) => {
    if (!String(input).includes("/v1/query")) {
      return Promise.resolve(Response.json([]));
    }
    const body = JSON.parse(String(init?.body));
    const affected = body.version === "1.0" &&
      ["busybox", "expat"].includes(body.package.name);
    return Promise.resolve(Response.json({
      vulns: affected
        ? [{ id: "ALPINE-CVE-2024-1001" }, { id: "ALPINE-CVE-2024-1002" }]
        : body.version
        ? []
        : [{ id: "ALPINE-CVE-2020-1" }],
    }));
  };
  const context = {
    signal: new AbortController().signal,
    globalArgs: { githubToken: "t", anityaBaseUrl: "https://example.org" },
    fetcher,
    readModelData: (binding: string) =>
      Promise.resolve(
        binding === "recipes"
          ? [
            recipe("busybox", ["busybox"], [], ["CVE-2024-1001-fix.patch"]),
            recipe("expat", ["expat-dev"], [], []),
            recipe("dbus", ["dbus"], ["expat-dev"], []),
          ]
          : [
            upstream("busybox", "1.0", "1.1"),
            upstream("expat", "1.0", "1.1"),
          ],
      ),
    writeResource: (
      _spec: string,
      name: string,
      data: Record<string, unknown>,
    ) => {
      written[name] = data;
      return Promise.resolve({ name });
    },
  };
  // deno-lint-ignore no-explicit-any
  const method = (model.methods as any).scanAdvisories;
  await method.execute(
    method.arguments.parse({
      ecosystems: ["Alpine:v3.23"],
      enrich: false,
      recipeBinding: "recipes",
    }),
    context,
  );
  const busybox = written["advisory-busybox"];
  assertEquals(busybox.alreadyPatched, ["CVE-2024-1001"]);
  assertEquals(
    (busybox.advisories as { id: string }[]).map((a) => a.id),
    ["CVE-2024-1002"],
  );
  assertEquals(busybox.embedded, false);
  const expat = written["advisory-expat"];
  assertEquals(expat.embedded, true);
  assertEquals(expat.dependents, ["dbus"]);
});

Deno.test("scanAdvisories fails when the recipe binding has no data", async () => {
  // deno-lint-ignore no-explicit-any
  const method = (model.methods as any).scanAdvisories;
  const attributes = {
    name: "x",
    currentVersion: "1",
    latestVersion: "2",
    isNewer: true,
    provider: "github",
    checkedAt: "2026-12-09T00:00:00Z",
    durationMs: 1,
    schemaVersion: 1,
  };
  await assertRejects(
    () =>
      method.execute(method.arguments.parse({}), {
        signal: new AbortController().signal,
        globalArgs: { githubToken: "t", anityaBaseUrl: "https://example.org" },
        readModelData: (binding: string) =>
          Promise.resolve(
            binding === "merelinux-upstream" ? [{ attributes }] : [],
          ),
        writeResource: () => Promise.reject(new Error("unexpected")),
      }),
    Error,
    "run its scan first",
  );
});

async function tarball(
  files: Record<string, string>,
  top: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const dir = await Deno.makeTempDir({ prefix: "scan-tarball-" });
  try {
    for (const [path, text] of Object.entries(files)) {
      const full = join(dir, "src", top, path);
      await Deno.mkdir(join(full, ".."), { recursive: true });
      await Deno.writeTextFile(full, text);
    }
    const out = join(dir, "out.tar.gz");
    // swamp-quality-ignore deno-command: test fixture archive, fixed argv
    const result = await new Deno.Command("tar", {
      args: ["-czf", out, "-C", join(dir, "src"), top],
    }).output();
    if (!result.success) throw new Error("tar failed");
    return await Deno.readFile(out);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

function notesScan(opts: {
  sourceUrl: string;
  name: string;
  fetcher: typeof fetch;
  repoDir?: string;
  args?: Record<string, unknown>;
  versions?: [string, string];
  /** Further recipe records, and the commit of the latest scan, to test which recipes are current. */
  extraRecipes?: Record<string, unknown>[];
  scanCommit?: string;
}) {
  const [currentVersion, latestVersion] = opts.versions ?? ["1.0.0", "1.0.1"];
  const upstream = {
    attributes: {
      name: opts.name,
      currentVersion,
      latestVersion,
      latestInSeries: latestVersion,
      isNewer: true,
      provider: "github",
      candidateUrl: "",
      checkedAt: "2026-12-10T00:00:00Z",
      durationMs: 1,
      schemaVersion: 1,
    },
  };
  const recipe = {
    attributes: {
      name: opts.name,
      version: currentVersion,
      ...(opts.scanCommit ? { commit: opts.scanCommit } : {}),
      url: "https://example.org/",
      depends: [],
      packages: [{ name: opts.name }],
      sources: [{
        url: opts.sourceUrl,
        isLocal: false,
        interpolatesVersion: true,
      }],
    },
  };
  const written: Record<string, Record<string, unknown>> = {};
  const context = {
    signal: new AbortController().signal,
    repoDir: opts.repoDir,
    globalArgs: { githubToken: "t", anityaBaseUrl: "https://example.org" },
    fetcher: opts.fetcher,
    readModelData: (binding: string, spec?: string) =>
      Promise.resolve(
        binding !== "recipes"
          ? [upstream]
          : spec === "scan"
          ? (opts.scanCommit
            ? [{ attributes: { commit: opts.scanCommit } }]
            : [])
          : [
            recipe,
            ...(opts.extraRecipes ?? []).map((attributes) => ({ attributes })),
          ],
      ),
    writeResource: (
      _s: string,
      name: string,
      data: Record<string, unknown>,
    ) => {
      written[name] = data;
      return Promise.resolve({ name });
    },
  };
  // deno-lint-ignore no-explicit-any
  const method = (model.methods as any).scanAdvisories;
  const args = method.arguments.parse({
    ecosystems: ["Alpine:v3.23"],
    recipeBinding: "recipes",
    ...opts.args,
  });
  return { run: () => method.execute(args, context), written };
}

Deno.test("scanAdvisories reads GitHub release notes and enriches the CVE from NVD and CISA", async () => {
  const urls: string[] = [];
  const fetcher: typeof fetch = (input) => {
    const url = String(input);
    urls.push(url);
    if (url.includes("/v1/query")) return Promise.resolve(Response.json({}));
    if (url.includes("/releases?")) {
      return Promise.resolve(Response.json([
        {
          tag_name: "v1.0.1",
          body: "Security: fixes CVE-2026-5001 in the parser.",
        },
        { tag_name: "v1.0.0", body: "Fixes CVE-2026-4000." },
      ]));
    }
    if (url.includes("/security-advisories")) {
      return Promise.resolve(Response.json([]));
    }
    if (url.includes("cisa.gov")) {
      return Promise.resolve(
        Response.json({ vulnerabilities: [{ cveID: "CVE-2026-5001" }] }),
      );
    }
    if (url.includes("nvd.nist.gov")) {
      return Promise.resolve(Response.json({
        vulnerabilities: [{
          cve: {
            id: "CVE-2026-5001",
            published: "2026-11-16T21:17:18.907",
            metrics: {
              cvssMetricV31: [{
                type: "Primary",
                cvssData: {
                  version: "3.1",
                  baseScore: 7.5,
                  baseSeverity: "HIGH",
                },
              }],
            },
          },
        }],
      }));
    }
    return Promise.reject(new Error(`unexpected request ${url}`));
  };
  const { run, written } = notesScan({
    name: "libfoo",
    sourceUrl:
      "https://github.com/o/libfoo/releases/download/v${recipe.version}/libfoo-${recipe.version}.tar.gz",
    fetcher,
  });
  await run();
  const record = written["advisory-libfoo"] as {
    status: string;
    advisories: {
      id: string;
      source: string;
      fixedIn?: string;
      cvss?: number;
      severity?: string;
      knownExploited?: boolean;
    }[];
    sources: { source: string; ok: boolean }[];
  };
  assertEquals(record.status, "fixed");
  assertEquals(record.advisories.length, 1);
  assertEquals(record.advisories[0], {
    id: "CVE-2026-5001",
    aliases: [],
    source: "notes",
    fixedIn: "1.0.1",
    summary: "Security: fixes CVE-2026-5001 in the parser.",
    cvss: 7.5,
    severity: "high",
    knownExploited: true,
    published: "2026-11-16T21:17:18.907",
  });
  assertEquals(
    record.sources.filter((s) =>
      s.source.startsWith("notes") || s.source === "nvd"
    ).map((s) => [s.source, s.ok]),
    [
      ["notes:github-releases", true],
      ["notes", true],
      ["nvd", true],
    ],
  );
});

Deno.test("scanAdvisories reads the notes inside the tarball only for the recipes it is asked to", async () => {
  const archive = await tarball({
    "Documentation/RelNotes/1.0.1.adoc":
      "Git v1.0.1 Release Notes\n\nThis addresses CVE-2026-6001 and CVE-2026-6002.\n",
    "NEWS": "Version 1.0.1\n\nFixes CVE-2026-6003.\n\nVersion 1.0.0\n\nold\n",
  }, "gitlike-1.0.1");
  const requested: string[] = [];
  const fetcher: typeof fetch = (input) => {
    const url = String(input);
    requested.push(url);
    if (url.includes("/v1/query")) return Promise.resolve(Response.json({}));
    if (url.endsWith("gitlike-1.0.1.tar.gz")) {
      return Promise.resolve(new Response(archive));
    }
    return Promise.reject(new Error(`unexpected request ${url}`));
  };
  const repoDir = await Deno.makeTempDir({ prefix: "scan-repo-" });
  try {
    const sourceUrl =
      "https://example.org/dist/gitlike-${recipe.version}.tar.gz";
    const without = notesScan({
      name: "gitlike",
      sourceUrl,
      fetcher,
      repoDir,
      args: { enrich: false },
    });
    await without.run();
    assertEquals(requested.some((u) => u.endsWith(".tar.gz")), false);
    assertEquals(
      (without.written["advisory-gitlike"].advisories as unknown[]).length,
      0,
    );

    const deep = notesScan({
      name: "gitlike",
      sourceUrl,
      fetcher,
      repoDir,
      args: { enrich: false, deepNotes: ["gitlike"] },
    });
    await deep.run();
    const record = deep.written["advisory-gitlike"] as {
      status: string;
      advisories: { id: string; fixedIn?: string }[];
      sources: { source: string; ok: boolean; note?: string }[];
    };
    assertEquals(record.status, "fixed");
    assertEquals(record.advisories.map((a) => [a.id, a.fixedIn]), [
      ["CVE-2026-6001", "1.0.1"],
      ["CVE-2026-6002", "1.0.1"],
      ["CVE-2026-6003", "1.0.1"],
    ]);
    assertEquals(
      record.sources.find((s) => s.source === "notes:tarball")?.note,
      "read 2 notes files",
    );
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("scanAdvisories records a tarball over the size limit and keeps going", async () => {
  const filler = Array.from({ length: 40 }, () => {
    const bytes = new Uint8Array(48_000);
    for (let i = 0; i < bytes.length; i += 65_536) {
      crypto.getRandomValues(
        bytes.subarray(i, Math.min(i + 65_536, bytes.length)),
      );
    }
    return btoa(String.fromCharCode(...bytes));
  }).join("\n");
  const archive = await tarball({
    "NEWS": "Version 1.0.1\n\nFixes CVE-2026-7001.\n\nVersion 1.0.0\n\nold\n",
    "filler.txt": filler,
  }, "big-1.0.1");
  assertEquals(archive.length > 1024 * 1024, true);
  const fetcher: typeof fetch = (input) =>
    String(input).includes("/v1/query")
      ? Promise.resolve(Response.json({}))
      : Promise.resolve(new Response(archive));
  const repoDir = await Deno.makeTempDir({ prefix: "scan-repo-" });
  try {
    const scan = notesScan({
      name: "big",
      sourceUrl: "https://example.org/big-${recipe.version}.tar.gz",
      fetcher,
      repoDir,
      args: { enrich: false, deepNotes: ["big"], maxTarballMiB: 1 },
    });
    await scan.run();
    const record = scan.written["advisory-big"] as {
      status: string;
      advisories: unknown[];
      sources: { source: string; ok: boolean; note?: string }[];
    };
    assertEquals(record.advisories, []);
    assertEquals(record.sources.find((s) => s.source === "notes:tarball"), {
      source: "notes:tarball",
      ok: false,
      note: "tarball is larger than 1 MiB",
    });
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("scanAdvisories makes no NVD request when enrichment is off", async () => {
  const urls: string[] = [];
  const fetcher: typeof fetch = (input, init) => {
    urls.push(String(input));
    if (!String(input).includes("/v1/query")) {
      return Promise.resolve(Response.json([]));
    }
    const affected = JSON.parse(String(init?.body)).version === "1.0.0";
    return Promise.resolve(
      Response.json(
        affected ? { vulns: [{ id: "ALPINE-CVE-2026-8001" }] } : {},
      ),
    );
  };
  const { run, written } = notesScan({
    name: "libbar",
    sourceUrl: "https://example.org/libbar-${recipe.version}.tar.gz",
    fetcher,
    args: { enrich: false },
  });
  await run();
  assertEquals(
    urls.some((u) => u.includes("nvd.nist.gov") || u.includes("cisa.gov")),
    false,
  );
  assertEquals(
    (written["advisory-libbar"].advisories as { cvss?: number }[])[0].cvss,
    undefined,
  );
});

const nvdFor = (product: string, ranges: unknown[] = []) =>
  Response.json({
    vulnerabilities: [{
      cve: {
        id: "CVE-2026-9100",
        published: "2026-11-16T21:17:18.907",
        metrics: {
          cvssMetricV31: [{
            type: "Primary",
            cvssData: { version: "3.1", baseScore: 8.1, baseSeverity: "HIGH" },
          }],
        },
        affected: [{
          affectedData: [{ vendor: product, product, versions: ranges }],
        }],
      },
    }],
  });

function services(
  releases: unknown[],
  cve: () => Response,
  seen: string[] = [],
  tracked = true,
): typeof fetch {
  return (input, init) => {
    const url = String(input);
    seen.push(url);
    if (url.includes("/v1/query")) {
      // OSV knows the package (a query without a version finds something) but
      // lists nothing as affecting a particular version.
      const known = tracked && !JSON.parse(String(init?.body)).version;
      return Promise.resolve(
        Response.json(known ? { vulns: [{ id: "ALPINE-CVE-2020-1" }] } : {}),
      );
    }
    if (url.includes("/releases?")) {
      return Promise.resolve(Response.json(releases));
    }
    if (url.includes("/security-advisories")) {
      return Promise.resolve(Response.json([]));
    }
    if (url.includes("cisa.gov")) {
      return Promise.resolve(Response.json({ vulnerabilities: [] }));
    }
    if (url.includes("nvd.nist.gov")) return Promise.resolve(cve());
    return Promise.reject(new Error(`unexpected request ${url}`));
  };
}

const GITHUB_SOURCE =
  "https://github.com/o/%NAME%/releases/download/v${recipe.version}/x-${recipe.version}.tar.gz";

Deno.test("a CVE the notes of the current release already announced is not new in the next one", async () => {
  const fetcher = services([
    {
      tag_name: "v2.54.1",
      body:
        "This release merges up the fixes in v2.53.1 to address CVE-2026-9100.",
    },
    { tag_name: "v2.53.1", body: "Security: fixes CVE-2026-9100." },
  ], () => nvdFor("gitlike"));
  const { run, written } = notesScan({
    name: "gitlike",
    sourceUrl: GITHUB_SOURCE.replace("%NAME%", "gitlike"),
    fetcher,
    versions: ["2.53.1", "2.54.1"],
  });
  await run();
  const record = written["advisory-gitlike"] as {
    status: string;
    advisories: unknown[];
  };
  assertEquals(record.advisories, []);
  assertEquals(record.status, "none-known");
});

Deno.test("a CVE NVD says the current version is outside the affected range of is set aside", async () => {
  const fetcher = services(
    [{ tag_name: "v2.54.1", body: "Security: fixes CVE-2026-9100." }],
    () =>
      nvdFor("gitlike", [{
        version: ">= 2.53.0, < 2.53.1",
        status: "affected",
      }]),
  );
  const { run, written } = notesScan({
    name: "gitlike",
    sourceUrl: GITHUB_SOURCE.replace("%NAME%", "gitlike"),
    fetcher,
    versions: ["2.53.1", "2.54.1"],
  });
  await run();
  const record = written["advisory-gitlike"] as {
    status: string;
    advisories: unknown[];
    notAffected: string[];
  };
  assertEquals(record.notAffected, ["CVE-2026-9100"]);
  assertEquals(record.advisories, []);
  assertEquals(record.status, "none-known");
});

Deno.test("a bundled library's CVE named in a project's notes is set aside under the other product", async () => {
  const fetcher = services(
    [{
      tag_name: "v1.0.1",
      body: "Patched our included libssh2 with fixes for CVE-2026-9100.",
    }],
    () => nvdFor("libssh2", [{ version: "1.11.1", status: "affected" }]),
  );
  const { run, written } = notesScan({
    name: "nmap",
    sourceUrl: GITHUB_SOURCE.replace("%NAME%", "nmap"),
    fetcher,
  });
  await run();
  const record = written["advisory-nmap"] as {
    status: string;
    advisories: unknown[];
    otherProducts: { id: string; product: string }[];
  };
  assertEquals(record.otherProducts, [{
    id: "CVE-2026-9100",
    product: "libssh2",
  }]);
  assertEquals(record.advisories, []);
  assertEquals(record.status, "none-known");
});

Deno.test("an advisory that applies to the current version and product stays listed", async () => {
  const fetcher = services(
    [{ tag_name: "v1.0.1", body: "Security: fixes CVE-2026-9100." }],
    () => nvdFor("libfoo", [{ version: "< 1.0.1", status: "affected" }]),
  );
  const { run, written } = notesScan({
    name: "libfoo",
    sourceUrl: GITHUB_SOURCE.replace("%NAME%", "libfoo"),
    fetcher,
  });
  await run();
  const record = written["advisory-libfoo"] as {
    status: string;
    advisories: { id: string }[];
    notAffected: string[];
    otherProducts: unknown[];
  };
  assertEquals(record.status, "fixed");
  assertEquals(record.advisories.map((a) => a.id), ["CVE-2026-9100"]);
  assertEquals(record.notAffected, []);
  assertEquals(record.otherProducts, []);
});

Deno.test("an http source is fetched over https for its release notes", async () => {
  const archive = await tarball({
    "NEWS": "Version 1.0.1\n\nFixes CVE-2026-9200.\n\nVersion 1.0.0\n\nold\n",
  }, "plain-1.0.1");
  const seen: string[] = [];
  const fetcher: typeof fetch = (input) => {
    const url = String(input);
    seen.push(url);
    if (url.includes("/v1/query")) return Promise.resolve(Response.json({}));
    if (url === "https://example.org/dist/plain-1.0.1.tar.gz") {
      return Promise.resolve(new Response(archive));
    }
    return Promise.reject(new Error(`unexpected request ${url}`));
  };
  const repoDir = await Deno.makeTempDir({ prefix: "scan-repo-" });
  try {
    const scan = notesScan({
      name: "plain",
      sourceUrl: "http://example.org/dist/plain-${recipe.version}.tar.gz",
      fetcher,
      repoDir,
      args: { enrich: false, deepNotes: ["plain"] },
    });
    await scan.run();
    assertEquals(seen.some((u) => u.startsWith("http://")), false);
    assertEquals(
      seen.includes("https://example.org/dist/plain-1.0.1.tar.gz"),
      true,
    );
    const record = scan.written["advisory-plain"] as {
      advisories: { id: string }[];
    };
    assertEquals(record.advisories.map((a) => a.id), ["CVE-2026-9200"]);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("a tarball URL that 404s at the target version is noted with the likely reason", async () => {
  const fetcher: typeof fetch = (input) =>
    String(input).includes("/v1/query")
      ? Promise.resolve(Response.json({}))
      : Promise.resolve(new Response("nope", { status: 404 }));
  const repoDir = await Deno.makeTempDir({ prefix: "scan-repo-" });
  try {
    const scan = notesScan({
      name: "series",
      sourceUrl: "https://example.org/2.42/series-${recipe.version}.tar.xz",
      fetcher,
      repoDir,
      args: { enrich: false, deepNotes: ["series"] },
    });
    await scan.run();
    const record = scan.written["advisory-series"] as {
      sources: { source: string; ok: boolean; note?: string }[];
    };
    const note = record.sources.find((s) => s.source === "notes:tarball");
    assertEquals(note?.ok, false);
    assertEquals(note?.note?.includes("HTTP 404"), true);
    assertEquals(note?.note?.includes("series or tag"), true);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("a removed recipe's old record is not scanned", async () => {
  const fetcher = services([], () => nvdFor("x"));
  const { run, written } = notesScan({
    name: "keeper",
    sourceUrl: GITHUB_SOURCE.replace("%NAME%", "keeper"),
    fetcher,
    scanCommit: "newcommit",
    args: { enrich: false },
    extraRecipes: [{
      name: "removed",
      version: "1.0.0",
      commit: "oldcommit",
      url: "https://example.org/",
      depends: [],
      packages: [{ name: "removed" }],
      sources: [],
    }],
  });
  await run();
  assertEquals(Object.keys(written), ["advisory-keeper"]);
});

Deno.test("currentRecipeRecords keeps the latest scan's records, and everything when it cannot tell", async () => {
  const mk = (name: string, commit?: string) => ({
    attributes: { name, ...(commit ? { commit } : {}) },
  });
  const context = (scan: unknown[]) => ({
    readModelData: (_b: string, spec?: string) =>
      Promise.resolve(
        spec === "scan"
          ? scan
          : [mk("a", "new"), mk("b", "old"), mk("c", "new")],
      ) as Promise<{ attributes: Record<string, unknown> }[]>,
  });
  const names = async (scan: unknown[]) =>
    (await currentRecipeRecords(context(scan), "m")).map((r) =>
      r.attributes.name
    );
  assertEquals(await names([{ attributes: { commit: "new" } }]), ["a", "c"]);
  assertEquals(await names([]), ["a", "b", "c"]);
  assertEquals(await names([{ attributes: { commit: "unknown" } }]), [
    "a",
    "b",
    "c",
  ]);
  assertEquals(await names([{ attributes: {} }]), ["a", "b", "c"]);
});

Deno.test("when a set-aside leaves nothing and no source tracks the package, the status is no-data", async () => {
  const fetcher = services(
    [{
      tag_name: "v1.0.1",
      body: "Patched our included libssh2 with fixes for CVE-2026-9100.",
    }],
    () => nvdFor("libssh2", [{ version: "1.11.1", status: "affected" }]),
    [],
    false,
  );
  const { run, written } = notesScan({
    name: "nmap",
    sourceUrl: GITHUB_SOURCE.replace("%NAME%", "nmap"),
    fetcher,
  });
  await run();
  const record = written["advisory-nmap"] as {
    status: string;
    tracked: boolean;
    advisories: unknown[];
  };
  assertEquals(record.advisories, []);
  assertEquals(record.tracked, false);
  assertEquals(record.status, "no-data");
});
