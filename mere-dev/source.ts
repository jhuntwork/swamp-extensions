import { z } from "npm:zod@4.1.12";
import { blake3 } from "npm:@noble/hashes@2.0.1/blake3.js";
import { join } from "node:path";
import {
  candidateUrl,
  githubRepo,
  isNewer,
  type LookupInput,
  lookupLatest,
  RateLimited,
} from "./lib/upstream.ts";
import { runCommand } from "./lib/runner.ts";
import {
  advisoriesForBump,
  type Advisory,
  type AdvisoryProviders,
  applyEnrichment,
  applyRecipeContext,
  idsToEnrich,
  type RecipeContext,
  reviewNotesAdvisories,
  type SourceNote,
  statusWithoutAdvisories,
} from "./lib/advisories.ts";
import { enrichIds } from "./lib/nvd.ts";
import { archiveNotes, githubReleaseNotes } from "./lib/notes_sources.ts";
import { idsFromNotes, type NotesFile } from "./lib/release_notes.ts";
import {
  bumpKind,
  compareVersions,
  inferTagPrefix,
  normalizePatchSuffix,
} from "./lib/versions.ts";

const GlobalArgs = z.object({
  githubToken: z.string().default("").meta({ sensitive: true }).describe(
    "Optional. Falls back to GITHUB_TOKEN, GH_TOKEN, then `gh auth token`.",
  ),
  anityaBaseUrl: z.string().url().default("https://release-monitoring.org"),
  nvdApiKey: z.string().default("").meta({ sensitive: true }).describe(
    "Optional NVD API key. Without one, NVD lookups are paced at one every " +
      "6.5 seconds.",
  ),
});

const FetchHashArgs = z.object({ url: z.string().url() });
const UpstreamSchema = z.object({
  name: z.string(),
  currentVersion: z.string(),
  latestVersion: z.string().optional(),
  latestInSeries: z.string().optional(),
  bumpKind: z.enum(["none", "patch", "minor", "major"]).optional(),
  isNewer: z.boolean(),
  provider: z.enum(["github", "anitya", "none"]),
  projectId: z.number().int().optional(),
  candidateUrl: z.string().optional(),
  note: z.string().optional(),
  checkedAt: z.string(),
  durationMs: z.number().nonnegative(),
  schemaVersion: z.literal(1),
});

const BumpSchema = z.object({
  recipe: z.string(),
  name: z.string(),
  currentVersion: z.string(),
  targetVersion: z.string(),
  targetSource: z.enum(["latestInSeries", "explicit"]),
  bumpKind: z.enum(["none", "patch", "minor", "major"]),
  latestVersion: z.string().optional(),
  latestInSeries: z.string().optional(),
  hardcodedVersion: z.object({ exact: z.boolean(), series: z.boolean() }),
  needsMigration: z.boolean(),
  releaseNotesUrl: z.string().optional(),
  releaseSummary: z.string().optional(),
  branch: z.string(),
  sources: z.array(z.object({
    url: z.string(),
    candidateUrl: z.string(),
    blake3: z.string(),
    bytes: z.number().int().nonnegative(),
  })),
  commit: z.string(),
  durationMs: z.number().nonnegative(),
  schemaVersion: z.literal(1),
});

const PrepareBumpArgs = z.object({
  recipeBinding: z.string().min(1).default("merelinux"),
  recipe: z.string().regex(/^[a-z0-9][a-z0-9._+-]*\/[a-z0-9][a-z0-9._+-]*$/i),
  version: z.string().default("").describe(
    "Empty targets the newest stable release in the recipe's current " +
      "series; set it to move to another version, such as a new series.",
  ),
});

const ArtifactSchema = z.object({
  url: z.string(),
  resolvedUrl: z.string(),
  path: z.string(),
  blake3: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().nonnegative(),
  cached: z.boolean(),
  arch: z.string(),
  os: z.string(),
  durationMs: z.number().nonnegative(),
});

const MAX_REDIRECTS = 5;

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Derive the stable cache key for a source URL. */
export async function urlKey(url: string): Promise<string> {
  return hex(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(url)),
    ),
  );
}

function requireHttps(url: string) {
  if (new URL(url).protocol !== "https:") {
    throw new Error("Source URL must use HTTPS");
  }
}

/** Follow redirects by hand so every hop is checked to be HTTPS. */
async function openResponse(
  url: string,
  signal: AbortSignal,
  fetcher: typeof fetch,
): Promise<{ response: Response; resolvedUrl: string }> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    requireHttps(current);
    const response = await fetcher(current, { signal, redirect: "manual" });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel();
      current = new URL(location, current).toString();
      continue;
    }
    return { response, resolvedUrl: current };
  }
  throw new Error(
    `Source download failed: more than ${MAX_REDIRECTS} redirects`,
  );
}

async function hashFile(path: string, signal: AbortSignal) {
  const hash = blake3.create();
  let bytes = 0;
  const file = await Deno.open(path, { read: true });
  try {
    for await (const chunk of file.readable) {
      signal.throwIfAborted();
      hash.update(chunk);
      bytes += chunk.length;
    }
  } catch (error) {
    try {
      file.close();
    } catch { /* The stream may already have closed it. */ }
    throw error;
  }
  return { blake3: hex(hash.digest()), bytes };
}

/** Return the cached artifact for a URL only if its bytes still match. */
async function cachedArtifact(
  url: string,
  directory: string,
  signal: AbortSignal,
) {
  const metaPath = join(directory, "by-url", `${await urlKey(url)}.json`);
  let meta: { blake3: string; resolvedUrl: string };
  try {
    meta = JSON.parse(await Deno.readTextFile(metaPath));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound || error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
  if (!/^[a-f0-9]{64}$/.test(meta.blake3)) return undefined;
  const path = join(directory, meta.blake3);
  try {
    const actual = await hashFile(path, signal);
    if (actual.blake3 !== meta.blake3) return undefined;
    return { path, resolvedUrl: meta.resolvedUrl, ...actual };
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
}

/** Download, hash, and atomically cache one HTTPS source artifact. */
export async function downloadArtifact(
  url: string,
  directory: string,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
) {
  requireHttps(url);
  signal.throwIfAborted();
  const started = performance.now();
  await Deno.mkdir(join(directory, "by-url"), { recursive: true });
  const cached = await cachedArtifact(url, directory, signal);
  if (cached) {
    return {
      url,
      resolvedUrl: cached.resolvedUrl,
      path: cached.path,
      blake3: cached.blake3,
      bytes: cached.bytes,
      cached: true,
      arch: Deno.build.arch,
      os: Deno.build.os,
      durationMs: performance.now() - started,
    };
  }
  const { response, resolvedUrl } = await openResponse(url, signal, fetcher);
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Source download failed: HTTP ${response.status}`);
  }
  const temporary = await Deno.makeTempFile({
    dir: directory,
    prefix: "download-",
  });
  const file = await Deno.open(temporary, { write: true });
  let bytes = 0;
  const hash = blake3.create();
  try {
    const reader = response.body.getReader();
    try {
      while (true) {
        signal.throwIfAborted();
        const { value, done } = await reader.read();
        if (done) break;
        hash.update(value);
        bytes += value.length;
        let offset = 0;
        while (offset < value.length) {
          offset += await file.write(value.subarray(offset));
        }
      }
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
    signal.throwIfAborted();
    const digest = hex(hash.digest());
    file.close();
    const path = join(directory, digest);
    await Deno.rename(temporary, path);
    const metaPath = join(directory, "by-url", `${await urlKey(url)}.json`);
    const metaTemporary = `${metaPath}.${crypto.randomUUID()}.tmp`;
    await Deno.writeTextFile(
      metaTemporary,
      JSON.stringify({ blake3: digest, resolvedUrl }),
    );
    await Deno.rename(metaTemporary, metaPath);
    return {
      url,
      resolvedUrl,
      path,
      blake3: digest,
      bytes,
      cached: false,
      arch: Deno.build.arch,
      os: Deno.build.os,
      durationMs: performance.now() - started,
    };
  } catch (error) {
    try {
      file.close();
    } catch { /* Already closed before rename. */ }
    await Deno.remove(temporary).catch((cleanupError) => {
      if (!(cleanupError instanceof Deno.errors.NotFound)) throw cleanupError;
    });
    throw error;
  }
}

const LatestArgs = z.object({
  name: z.string().min(1),
  currentVersion: z.string().min(1),
  url: z.string().default(""),
  sourceUrl: z.string().default(""),
  anityaProjectId: z.number().int().optional(),
});

const AdvisorySchema = z.object({
  name: z.string(),
  currentVersion: z.string(),
  targetVersion: z.string(),
  status: z.enum(["fixed", "none-known", "no-data"]).describe(
    "fixed: advisories the bump resolves. none-known: a source tracks the " +
      "package and nothing affects the current version. no-data: no source " +
      "covers the package, which says nothing about its security.",
  ),
  advisories: z.array(z.object({
    id: z.string(),
    aliases: z.array(z.string()),
    source: z.enum(["osv", "ghsa", "notes"]),
    severity: z.string().optional(),
    summary: z.string().optional(),
    fixedIn: z.string().optional(),
    cvss: z.number().optional(),
    knownExploited: z.boolean().optional(),
    published: z.string().optional(),
  })),
  tracked: z.boolean().default(false).describe(
    "Whether OSV knows the package at all. It is what separates none-known " +
      "from no-data when nothing is left to fix.",
  ),
  alreadyPatched: z.array(z.string()).default([]).describe(
    "Advisories the bump fixes that the recipe already patches, found by CVE " +
      "ID in its source file names. They are not counted in advisories.",
  ),
  embedded: z.boolean().default(false).describe(
    "The recipe ships only development packages, so its consumers carry its " +
      "code from their own builds and a fix reaches users only when they are " +
      "rebuilt.",
  ),
  dependents: z.array(z.string()).default([]).describe(
    "For an embedded recipe, the recipes that depend on its packages.",
  ),
  notAffected: z.array(z.string()).default([]).describe(
    "IDs the release notes name as fixed, which NVD says do not affect the " +
      "current version. They are not counted in advisories.",
  ),
  otherProducts: z.array(z.object({ id: z.string(), product: z.string() }))
    .default([]).describe(
      "IDs the release notes name, which NVD lists against another product, " +
        "such as a library the project bundles. They are not counted in " +
        "advisories; the product's own recipe is where they matter.",
    ),
  sources: z.array(z.object({
    source: z.string(),
    ok: z.boolean(),
    note: z.string().optional(),
  })),
  checkedAt: z.string(),
  durationMs: z.number().nonnegative(),
  schemaVersion: z.literal(1),
});

const ScanAdvisoriesArgs = z.object({
  upstreamBinding: z.string().min(1).default("merelinux-upstream").describe(
    "The source binding whose scanLatest results list the pending bumps.",
  ),
  ecosystems: z.array(z.string().min(1)).min(1).default([
    "Alpine:v3.23",
    "Debian:13",
  ]).describe("OSV ecosystems to query by package name and version."),
  recipeBinding: z.string().min(1).default("merelinux").describe(
    "The recipes binding whose scan data names each recipe's sources, " +
      "packages and dependencies.",
  ),
  nameAliases: z.record(z.string(), z.string()).default({}).describe(
    "Recipe name to package name, for recipes the ecosystems name differently.",
  ),
  concurrency: z.number().int().min(1).max(8).default(4),
  recipes: z.array(z.string().min(1)).default([]).describe(
    "Scan only these recipes. Empty scans every recipe with a newer version.",
  ),
  deepNotes: z.array(z.string().min(1)).default([]).describe(
    "Recipes whose source tarball at the target version is downloaded to " +
      "read the release notes inside it. This finds fixes OSV has not " +
      "indexed yet, for projects with no GitHub releases, but downloads " +
      "the whole tarball, so name only the recipes you want checked.",
  ),
  maxTarballMiB: z.number().int().min(1).max(1024).default(100).describe(
    "Skip the release notes of a tarball larger than this.",
  ),
  enrich: z.boolean().default(true).describe(
    "Look up CVSS, severity and known-exploited status for CVE IDs in NVD " +
      "and CISA's catalog.",
  ),
  nvdMaxLookups: z.number().int().min(0).max(1000).default(40).describe(
    "Most NVD lookups per scan. Lookups are interleaved across recipes.",
  ),
});

const ScanLatestArgs = z.object({
  recipeBinding: z.string().min(1).default("merelinux"),
  concurrency: z.number().int().min(1).max(16).default(4),
});

type UpstreamContext = {
  repoDir?: string;
  signal: AbortSignal;
  globalArgs: z.infer<typeof GlobalArgs>;
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  readModelData: (
    name: string,
    spec?: string,
  ) => Promise<{ attributes: Record<string, unknown> }[]>;
  fetcher?: typeof fetch;
};

/**
 * The recipe records of the latest scan. A recipe that was removed keeps its
 * last record, so records scanned at an earlier commit than the latest scan
 * summary's are left out. With no usable summary every record is kept.
 */
export async function currentRecipeRecords(
  context: Pick<UpstreamContext, "readModelData">,
  binding: string,
): Promise<{ attributes: Record<string, unknown> }[]> {
  const records = await context.readModelData(binding, "recipe");
  const scans = await context.readModelData(binding, "scan");
  const commit = scans.map((scan) => scan.attributes.commit).find((c) =>
    typeof c === "string" && c !== ""
  );
  if (commit === undefined) return records;
  const current = records.filter((r) => r.attributes.commit === commit);
  return current.length > 0 ? current : records;
}

/** Explicit token, then GITHUB_TOKEN / GH_TOKEN, then `gh auth token`. */
export async function resolveGithubToken(
  configured: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (configured) return configured;
  const fromEnv = Deno.env.get("GITHUB_TOKEN") || Deno.env.get("GH_TOKEN");
  if (fromEnv) return fromEnv;
  try {
    const result = await runCommand("gh", ["auth", "token"], {
      signal,
      timeoutMs: 10_000,
    });
    const token = result.stdout.trim();
    return result.exitCode === 0 && token ? token : undefined;
  } catch {
    return undefined;
  }
}

async function providersFor(context: UpstreamContext) {
  const globals = GlobalArgs.parse(context.globalArgs);
  return {
    fetcher: context.fetcher ?? fetch,
    githubToken: await resolveGithubToken(globals.githubToken, context.signal),
    anityaBaseUrl: globals.anityaBaseUrl,
    signal: AbortSignal.any([context.signal, AbortSignal.timeout(300_000)]),
    nvdApiKey: globals.nvdApiKey,
  };
}

/** Convert parsed recipe data into an upstream lookup request. */
export function recipeToInput(a: Record<string, unknown>): LookupInput {
  const sources = (a.sources ?? []) as {
    url: string;
    isLocal: boolean;
    interpolatesVersion: boolean;
  }[];
  const remote = sources.filter((s) => !s.isLocal);
  const source = remote.find((s) => s.interpolatesVersion) ?? remote[0];
  return {
    name: String(a.name),
    currentVersion: String(a.version),
    url: String(a.url ?? ""),
    // Resolve the variables that do not change between versions, so tag
    // prefixes can be read off the URL (${recipe.version} stays in place).
    sourceUrl: (source?.url ?? "")
      .replaceAll("${recipe.url}", String(a.url ?? "").replace(/\/+$/, ""))
      .replaceAll("${recipe.name}", String(a.name)),
    ...(a.upstreamOverride
      ? { override: a.upstreamOverride as LookupInput["override"] }
      : {}),
  };
}

async function lookupOne(
  input: LookupInput,
  providers: Awaited<ReturnType<typeof providersFor>>,
  context: UpstreamContext,
  state: { rateLimited: boolean } = { rateLimited: false },
) {
  const started = performance.now();
  let result: Awaited<ReturnType<typeof lookupLatest>>;
  try {
    if (state.rateLimited) {
      result = { provider: "none", note: "skipped: GitHub rate limit reached" };
    } else {
      result = await lookupLatest(input, providers);
    }
  } catch (error) {
    if (error instanceof RateLimited) state.rateLimited = true;
    result = {
      provider: "none",
      note: (error instanceof Error ? error.message : String(error)).slice(
        0,
        300,
      ),
    };
  }
  return await context.writeResource("upstream", `upstream-${input.name}`, {
    name: input.name,
    currentVersion: input.currentVersion,
    ...(result.latestVersion ? { latestVersion: result.latestVersion } : {}),
    ...(result.latestInSeries ? { latestInSeries: result.latestInSeries } : {}),
    ...(result.latestVersion
      ? {
        bumpKind: bumpKind(
          input.currentVersion,
          result.latestVersion,
          input.override?.patchSuffix,
        ),
      }
      : {}),
    isNewer: isNewer(
      input.currentVersion,
      result.latestVersion,
      input.override?.patchSuffix,
    ),
    provider: result.provider,
    ...(result.projectId !== undefined ? { projectId: result.projectId } : {}),
    ...(candidateUrl(input.sourceUrl, result.latestVersion)
      ? { candidateUrl: candidateUrl(input.sourceUrl, result.latestVersion) }
      : {}),
    ...(result.note ? { note: result.note } : {}),
    checkedAt: new Date().toISOString(),
    durationMs: performance.now() - started,
    schemaVersion: 1,
  });
}

/**
 * Advisories named in upstream's release notes for the versions after the
 * current one up to the target: GitHub release bodies when the recipe has a
 * GitHub repository, and the notes files inside the target tarball for the
 * recipes the caller names. A source that fails is noted, not thrown.
 */
async function releaseNoteAdvisories(
  item: { name: string; current: string; target: string },
  input: LookupInput | undefined,
  args: z.infer<typeof ScanAdvisoriesArgs>,
  providers: {
    fetcher: typeof fetch;
    signal: AbortSignal;
    githubToken?: string;
  },
  repoDir: string | undefined,
): Promise<{ advisories: Advisory[]; sources: SourceNote[] }> {
  const files: NotesFile[] = [];
  const sources: SourceNote[] = [];
  const failure = (source: string, error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    sources.push({
      source,
      ok: false,
      note: (message.includes("HTTP 404")
        ? `${message}; the URL may name a series or tag the target version does not use`
        : message).slice(0, 200),
    });
  };
  const sourceUrl = input
    ? candidateUrl(input.sourceUrl, item.target)
    : undefined;
  const override = input?.override?.github?.split("/");
  const repo = override?.length === 2
    ? { owner: override[0], repo: override[1] }
    : githubRepo(sourceUrl ?? "", input?.url ?? "");
  if (repo && input) {
    const prefixes = input.override?.tagPrefix !== undefined
      ? [input.override.tagPrefix]
      : [...new Set([inferTagPrefix(input.sourceUrl), "v", ""])]
        .filter((p): p is string => p !== undefined);
    try {
      const found = await githubReleaseNotes(
        repo,
        item.current,
        item.target,
        prefixes,
        providers,
      );
      files.push(...found.files);
      sources.push({
        source: "notes:github-releases",
        ok: true,
        note: found.note,
      });
    } catch (error) {
      failure("notes:github-releases", error);
    }
  }
  if (args.deepNotes.includes(item.name)) {
    if (!repoDir || !sourceUrl) {
      sources.push({
        source: "notes:tarball",
        ok: false,
        note: !repoDir
          ? "no repository directory to cache the download"
          : "the source URL has no version to substitute",
      });
    } else {
      try {
        // Only notes are read from this download, but an http:// one could be
        // altered on the way, so ask for the https:// address of the same file.
        const artifact = await downloadArtifact(
          sourceUrl.replace(/^http:\/\//, "https://"),
          join(repoDir, ".swamp", "mere", "downloads"),
          providers.signal,
          providers.fetcher,
        );
        if (artifact.bytes > args.maxTarballMiB * 1024 * 1024) {
          sources.push({
            source: "notes:tarball",
            ok: false,
            note: `tarball is larger than ${args.maxTarballMiB} MiB`,
          });
        } else {
          const found = await archiveNotes(
            artifact.path,
            item.current,
            item.target,
            providers.signal,
            sourceUrl,
          );
          files.push(...found.files);
          sources.push({
            source: "notes:tarball",
            ok: true,
            note: found.note,
          });
        }
      } catch (error) {
        failure("notes:tarball", error);
      }
    }
  }
  const { ids, skipped } = idsFromNotes(files, item.current, item.target);
  if (files.length > 0 || skipped.length > 0) {
    sources.push({
      source: "notes",
      ok: true,
      note: `${ids.length} ID${
        ids.length === 1 ? "" : "s"
      } in ${files.length} file${files.length === 1 ? "" : "s"}${
        skipped.length ? `; skipped: ${skipped.join("; ")}` : ""
      }`.slice(0, 300),
    });
  }
  return {
    advisories: ids.map((id) => ({
      id: id.id,
      aliases: [],
      source: "notes" as const,
      ...(id.version ? { fixedIn: id.version } : {}),
      summary: id.line.slice(0, 200),
    })),
    sources,
  };
}

/** Behavior that resolves upstream versions and hashes source artifacts. */
export const model = {
  type: "@jeremy/mere-dev/source",
  version: "2026.11.13.5",
  description:
    "Upstream version lookup for merelinux recipes, and source download and hashing for version bumps.",
  upgrades: [{
    toVersion: "2026.11.13.5",
    description:
      "Moved from @jeremy/mere/source to @jeremy/mere-dev/source. Methods, arguments, and resources are unchanged.",
    upgradeAttributes: (
      old: Record<string, unknown>,
    ): Record<string, unknown> => old,
  }],
  globalArguments: GlobalArgs,
  resources: {
    bump: {
      description:
        "What a bump of one recipe will do, with its new source hashes",
      schema: BumpSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    upstream: {
      description: "Latest upstream version of one recipe",
      schema: UpstreamSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    advisory: {
      description:
        "Security advisories fixed by moving one recipe to its target version",
      schema: AdvisorySchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    artifact: {
      description: "Downloaded source and its BLAKE3 digest",
      schema: ArtifactSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    prepareBump: {
      description:
        "Decide and prepare a version bump for one recipe: look up upstream, " +
        "pick the target (the newest in the current series unless `version` " +
        "is given), and download and hash every source whose URL carries the " +
        "version. Writes the plan; edits nothing.",
      kind: "read",
      arguments: PrepareBumpArgs,
      execute: async (
        args: z.infer<typeof PrepareBumpArgs>,
        context: UpstreamContext & { repoDir: string },
      ) => {
        const started = performance.now();
        const rel = `recipes/${args.recipe}/recipe.kdl`;
        const records = await context.readModelData(
          args.recipeBinding,
          "recipe",
        );
        const found = records.find((r) => r.attributes.path === rel);
        if (!found) {
          throw new Error(
            `no data for ${args.recipe} in "${args.recipeBinding}"; run its scan first`,
          );
        }
        const a = found.attributes;
        const input = recipeToInput(a);
        const suffix = input.override?.patchSuffix;
        const providers = await providersFor(context);
        const lookup = await lookupLatest(input, providers, {
          includeReleaseSummary: true,
        });
        let targetVersion = args.version;
        let targetSource: "explicit" | "latestInSeries" = "explicit";
        if (!targetVersion) {
          targetSource = "latestInSeries";
          targetVersion = lookup.latestInSeries ?? "";
          if (
            !targetVersion ||
            !isNewer(input.currentVersion, targetVersion, suffix)
          ) {
            throw new Error(
              `${input.name} has nothing newer in its ${input.currentVersion} series` +
                (lookup.latestVersion &&
                    lookup.latestVersion !== input.currentVersion
                  ? `; the newest upstream is ${lookup.latestVersion}, pass version to move to it`
                  : lookup.note
                  ? ` (${lookup.note})`
                  : ""),
            );
          }
        } else if (
          compareVersions(
            normalizePatchSuffix(targetVersion, suffix),
            normalizePatchSuffix(input.currentVersion, suffix),
          ) <= 0
        ) {
          throw new Error(
            `${input.name} is at ${input.currentVersion}; ${targetVersion} is not newer`,
          );
        }
        const raw = (a.sources as {
          url: string;
          isLocal: boolean;
          interpolatesVersion: boolean;
        }[]).filter((x) => !x.isLocal && x.interpolatesVersion);
        const sources = [];
        for (const source of raw) {
          context.signal.throwIfAborted();
          const candidate = source.url
            .replaceAll("${recipe.version}", targetVersion)
            .replaceAll("${recipe.name}", input.name)
            .replaceAll(
              "${recipe.url}",
              String(a.url ?? "").replace(/\/+$/, ""),
            );
          if (candidate.includes("${")) {
            throw new Error(
              `source "${source.url}" uses a variable prepareBump cannot resolve`,
            );
          }
          const artifact = await downloadArtifact(
            candidate,
            join(context.repoDir, ".swamp", "mere", "downloads"),
            AbortSignal.any([context.signal, AbortSignal.timeout(600_000)]),
          );
          sources.push({
            url: source.url,
            candidateUrl: candidate,
            blake3: artifact.blake3,
            bytes: artifact.bytes,
          });
        }
        const releaseNotesUrl = lookup.releaseUrls?.[targetVersion] ??
          lookup.projectUrl;
        const kind = bumpKind(input.currentVersion, targetVersion, suffix);
        const hardcoded = a.hardcodedVersion as {
          exact: boolean;
          series: boolean;
        };
        const handle = await context.writeResource(
          "bump",
          `bump-${input.name}`,
          {
            recipe: args.recipe,
            name: input.name,
            currentVersion: input.currentVersion,
            targetVersion,
            targetSource,
            bumpKind: kind,
            ...(lookup.latestVersion
              ? { latestVersion: lookup.latestVersion }
              : {}),
            ...(lookup.latestInSeries
              ? { latestInSeries: lookup.latestInSeries }
              : {}),
            hardcodedVersion: hardcoded,
            releaseNotesUrl,
            ...(lookup.releaseSummaries?.[targetVersion]
              ? { releaseSummary: lookup.releaseSummaries[targetVersion] }
              : {}),
            needsMigration: kind === "major" || kind === "minor" ||
              targetSource === "explicit" || hardcoded.exact ||
              hardcoded.series,
            branch: `bump-${input.name}-${targetVersion}`.replace(
              /[^A-Za-z0-9._-]/g,
              "-",
            ),
            sources,
            commit: String(a.commit ?? ""),
            durationMs: performance.now() - started,
            schemaVersion: 1,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    latest: {
      description:
        "Find the newest stable upstream version of one recipe: GitHub tags " +
        "(then releases) for github.com sources, else Anitya, matched on the " +
        "recipe homepage to avoid name collisions.",
      kind: "read",
      arguments: LatestArgs,
      execute: async (
        args: z.infer<typeof LatestArgs>,
        context: UpstreamContext,
      ) => {
        const providers = await providersFor(context);
        const handle = await lookupOne(args, providers, context);
        return { dataHandles: [handle] };
      },
    },
    scanLatest: {
      description:
        "Look up the latest upstream version of every recipe in one call " +
        "(fan-out over a recipe binding's scan data), with bounded " +
        "concurrency. A failed lookup is recorded as a note on that " +
        "recipe's upstream resource, never as a failure of the scan.",
      kind: "read",
      arguments: ScanLatestArgs,
      execute: async (
        args: z.infer<typeof ScanLatestArgs>,
        context: UpstreamContext,
      ) => {
        const providers = await providersFor(context);
        const records = await currentRecipeRecords(context, args.recipeBinding);
        if (records.length === 0) {
          throw new Error(
            `no recipe data in "${args.recipeBinding}"; run its scan first`,
          );
        }
        const inputs = records.map((r) => recipeToInput(r.attributes));
        const handles: { name: string }[] = new Array(inputs.length);
        let next = 0;
        const state = { rateLimited: false };
        await Promise.all(
          Array.from({ length: args.concurrency }, async () => {
            while (next < inputs.length) {
              context.signal.throwIfAborted();
              const index = next++;
              handles[index] = await lookupOne(
                inputs[index],
                providers,
                context,
                state,
              );
            }
          }),
        );
        return { dataHandles: handles };
      },
    },
    scanAdvisories: {
      description:
        "For every recipe with a newer upstream version, list the security " +
        "advisories the bump fixes: those that affect the current version " +
        "but not the target. Reads OSV (Alpine and Debian data) and GitHub " +
        "repository advisories. A recipe no source covers is reported as " +
        "no-data, never as clean. A failed source is noted on the recipe, " +
        "not a failure of the scan.",
      kind: "read",
      arguments: ScanAdvisoriesArgs,
      execute: async (
        args: z.infer<typeof ScanAdvisoriesArgs>,
        context: UpstreamContext,
      ) => {
        const base = await providersFor(context);
        // NVD pacing and tarball downloads outlast the default five minutes.
        const signal = AbortSignal.any([
          context.signal,
          AbortSignal.timeout(30 * 60_000),
        ]);
        const providers: AdvisoryProviders = {
          fetcher: base.fetcher,
          signal,
          ...(base.githubToken ? { githubToken: base.githubToken } : {}),
          ecosystems: args.ecosystems,
          nameAliases: args.nameAliases,
        };
        const records = await context.readModelData(
          args.upstreamBinding,
          "upstream",
        );
        if (records.length === 0) {
          throw new Error(
            `no upstream data in "${args.upstreamBinding}"; run its scanLatest first`,
          );
        }
        const recipeRecords = await currentRecipeRecords(
          context,
          args.recipeBinding,
        );
        if (recipeRecords.length === 0) {
          throw new Error(
            `no recipe data in "${args.recipeBinding}"; run its scan first`,
          );
        }
        const existing = new Set(
          recipeRecords.map((r) => String(r.attributes.name)),
        );
        const wanted = new Set(args.recipes);
        const pending = records.map((r) => UpstreamSchema.parse(r.attributes))
          .flatMap((u) => {
            const target = [u.latestInSeries, u.latestVersion].find((v) =>
              v !== undefined && compareVersions(v, u.currentVersion) > 0
            );
            return u.isNewer && target && existing.has(u.name) &&
                (wanted.size === 0 || wanted.has(u.name))
              ? [{
                name: u.name,
                current: u.currentVersion,
                target,
                repo: githubRepo(u.candidateUrl ?? ""),
              }]
              : [];
          });
        const recipes: RecipeContext[] = recipeRecords.map((r) => ({
          name: String(r.attributes.name),
          depends: (r.attributes.depends ?? []) as string[],
          packages: (r.attributes.packages ?? []) as { name: string }[],
          sources: (r.attributes.sources ?? []) as { url: string }[],
        }));
        const gathered: {
          item: (typeof pending)[number];
          result: ReturnType<typeof applyRecipeContext>;
          started: number;
          notAffected: string[];
          otherProducts: { id: string; product: string }[];
        }[] = new Array(pending.length);
        let next = 0;
        await Promise.all(
          Array.from({ length: args.concurrency }, async () => {
            while (next < pending.length) {
              signal.throwIfAborted();
              const index = next++;
              const item = pending[index];
              const started = performance.now();
              const attributes = recipeRecords.find((r) =>
                String(r.attributes.name) === item.name
              )?.attributes;
              const notes = await releaseNoteAdvisories(
                item,
                attributes ? recipeToInput(attributes) : undefined,
                args,
                {
                  fetcher: base.fetcher,
                  signal,
                  githubToken: base.githubToken,
                },
                context.repoDir,
              );
              const result = applyRecipeContext(
                await advisoriesForBump(
                  {
                    name: item.name,
                    current: item.current,
                    target: item.target,
                    ...(item.repo ? { githubRepo: item.repo } : {}),
                  },
                  providers,
                  notes,
                ),
                recipes.find((recipe) => recipe.name === item.name),
                recipes,
              );
              gathered[index] = {
                item,
                result,
                started,
                notAffected: [],
                otherProducts: [],
              };
            }
          }),
        );
        if (args.enrich) {
          const ids = idsToEnrich(gathered.map((g) => g.result));
          if (ids.length > 0) {
            const enrichment = await enrichIds(ids, {
              fetcher: base.fetcher,
              signal,
              ...(base.nvdApiKey ? { apiKey: base.nvdApiKey } : {}),
            }, args.nvdMaxLookups);
            for (const entry of gathered) {
              const { item, result } = entry;
              if (result.advisories.length === 0) continue;
              applyEnrichment(result.advisories, enrichment);
              const review = reviewNotesAdvisories(
                result.advisories,
                enrichment,
                {
                  names: [item.name, args.nameAliases[item.name]].filter((n) =>
                    n !== undefined
                  ),
                  current: item.current,
                },
              );
              result.advisories = review.advisories;
              entry.notAffected = review.notAffected;
              entry.otherProducts = review.otherProducts;
              if (result.advisories.length === 0 && result.status === "fixed") {
                result.status = statusWithoutAdvisories(result);
              }
              result.sources.push({
                source: "nvd",
                ok: enrichment.notes.length === 0,
                ...(enrichment.notes.length
                  ? { note: enrichment.notes.join("; ").slice(0, 300) }
                  : {}),
              });
            }
          }
        }
        const handles: { name: string }[] = [];
        for (
          const { item, result, started, notAffected, otherProducts }
            of gathered
        ) {
          handles.push(
            await context.writeResource("advisory", `advisory-${item.name}`, {
              name: item.name,
              currentVersion: item.current,
              targetVersion: item.target,
              ...result,
              notAffected,
              otherProducts,
              checkedAt: new Date().toISOString(),
              durationMs: performance.now() - started,
              schemaVersion: 1,
            }),
          );
        }
        return { dataHandles: handles };
      },
    },
    fetchHash: {
      description:
        "Download an HTTPS source and compute BLAKE3 without shell commands. HTTPS redirects are followed (max 5); a verified cache is reused by URL.",
      // Read: touches only the scratch download cache, no tracked or remote state.
      kind: "read",
      arguments: FetchHashArgs,
      execute: async (args: z.infer<typeof FetchHashArgs>, context: {
        repoDir: string;
        signal: AbortSignal;
        writeResource: (
          spec: string,
          name: string,
          data: Record<string, unknown>,
        ) => Promise<{ name: string }>;
      }) => {
        const artifact = await downloadArtifact(
          args.url,
          join(context.repoDir, ".swamp", "mere", "downloads"),
          AbortSignal.any([context.signal, AbortSignal.timeout(300_000)]),
        );
        const urlDigest = await urlKey(args.url);
        const handle = await context.writeResource(
          "artifact",
          `artifact-${urlDigest}`,
          artifact,
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
