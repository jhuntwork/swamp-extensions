// ABOUTME: Executes typed commands inside a Mere Linux shell namespace.
// ABOUTME: Verifies downloaded Mere binaries and propagates model cancellation.
// deno-lint-ignore-file no-import-prefix
import { z } from "npm:zod@4.4.3";

const CODEBERG_API =
  "https://api.github.com/repos/jhuntwork/mere/releases/latest";
const DOWNLOAD_BASE = "https://github.com/jhuntwork/mere/releases/download";
const CONFIG_URL = "https://pkgs.merelinux.org/config.kdl";
const KEY_URL = "https://pkgs.merelinux.org/mere.pub";
const MAX_OUTPUT_BYTES = 1024 * 1024;

const GlobalArgsSchema = z.object({
  mereVersion: z.string().default("latest").describe(
    "Mere version to use. 'latest' resolves from Codeberg releases API, or pin e.g. '0.18.2'.",
  ),
  mereSHA256: z.string().default("").describe(
    "Optional expected SHA-256 for the selected Mere binary. When empty, use the release SHA256SUMS asset.",
  ),
  mereRoot: z.string().default("").describe(
    "Dedicated root path for the mere tree. Empty = auto ($SWAMP_REPO_DIR/.swamp/mere-shell/root).",
  ),
  useHostStore: z.boolean().default(false).describe(
    "Use the host Mere root (/), sharing its /mere/store; requires mereRoot to be empty or '/'.",
  ),
});

const PackageNameSchema = z.string().regex(
  /^[A-Za-z0-9@._+:/-]+$/,
  "package names may contain only package identifier characters",
);

/**
 * A package for the shell: a bare name takes the newest version the
 * repository has when the shell is first built, or `{ name, version }` pins
 * that exact version. Mere reuses a built shell for as long as the profile
 * text is unchanged, so only a pinned package moves when the pin does.
 */
export const PackageSpecSchema = z.union([
  PackageNameSchema,
  z.object({
    name: PackageNameSchema,
    version: z.string().regex(
      /^[A-Za-z0-9._+~-]+$/,
      "package versions may contain only version characters",
    ),
  }).strict(),
]);
export type PackageSpec = z.infer<typeof PackageSpecSchema>;

const ResultSchema = z.object({
  exitCode: z.number(),
  stdout: z.string(),
  stderr: z.string(),
  truncated: z.boolean(),
  durationMs: z.number(),
  mereVersion: z.string(),
  mereRoot: z.string(),
  packages: z.array(PackageSpecSchema),
  argv: z.array(z.string()),
  success: z.boolean(),
  error: z.string().optional(),
});

/** Run one subprocess and bind it to the model cancellation signal. */
export async function runCommand(
  command: string,
  options: Deno.CommandOptions,
  signal?: AbortSignal,
): Promise<Deno.CommandOutput> {
  // swamp-quality-ignore deno-command
  const child = new Deno.Command(command, options).spawn();
  if (!signal) return await child.output();

  const terminate = () => {
    try {
      child.kill("SIGTERM");
    } catch {
      // The child may have exited between the abort and kill calls.
    }
  };
  signal.addEventListener("abort", terminate, { once: true });
  try {
    if (signal.aborted) terminate();
    return await child.output();
  } finally {
    signal.removeEventListener("abort", terminate);
  }
}

/** Parse the SHA-256 for one release binary from a SHA256SUMS manifest. */
export function parseSHA256SUMS(sums: string, binaryName: string): string {
  for (const line of sums.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 2) continue;
    if (fields[1].replace(/^\*/, "") !== binaryName) continue;
    if (!/^[a-fA-F0-9]{64}$/.test(fields[0])) continue;
    return fields[0].toLowerCase();
  }
  throw new Error(`SHA256SUMS does not contain a digest for ${binaryName}`);
}

/** Calculate a lowercase SHA-256 digest for binary content. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const input = new Uint8Array(bytes.byteLength);
  input.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", input);
  return Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function resolveVersion(
  version: string,
  signal?: AbortSignal,
): Promise<string> {
  if (version !== "latest") return version;
  const res = await fetch(CODEBERG_API, { signal });
  if (!res.ok) {
    throw new Error(`Failed to fetch latest mere version: ${res.status}`);
  }
  const data: unknown = await res.json();
  if (
    typeof data !== "object" || data === null ||
    typeof (data as { tag_name?: unknown }).tag_name !== "string"
  ) {
    throw new Error("Latest Mere release response does not contain tag_name");
  }
  const tag = (data as { tag_name: string }).tag_name;
  return tag.startsWith("v") ? tag.slice(1) : tag;
}

function getArch(): string {
  return Deno.build.arch;
}

async function publishedDigest(
  version: string,
  binaryName: string,
  signal?: AbortSignal,
): Promise<string> {
  const response = await fetch(`${DOWNLOAD_BASE}/v${version}/SHA256SUMS`, {
    signal,
  });
  if (!response.ok) {
    throw new Error(
      `Failed to fetch Mere SHA256SUMS for ${version}: ${response.status}`,
    );
  }
  return parseSHA256SUMS(await response.text(), binaryName);
}

async function ensureBinary(
  version: string,
  cacheDir: string,
  configuredDigest: string,
  signal?: AbortSignal,
): Promise<string> {
  const arch = getArch();
  const binaryName = `mere-${version}-linux-${arch}`;
  const binaryPath = `${cacheDir}/${binaryName}`;
  const expected = configuredDigest ||
    await publishedDigest(version, binaryName, signal);
  if (!/^[a-fA-F0-9]{64}$/.test(expected)) {
    throw new Error(
      "Configured mereSHA256 must be a 64-character hexadecimal SHA-256 digest",
    );
  }

  try {
    const cached = await Deno.readFile(binaryPath);
    if ((await sha256Hex(cached)) === expected.toLowerCase()) return binaryPath;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }

  await Deno.mkdir(cacheDir, { recursive: true });
  const url = `${DOWNLOAD_BASE}/v${version}/${binaryName}`;
  const res = await fetch(url, { signal });
  if (!res.ok) {
    throw new Error(
      `Failed to download mere ${version} for ${arch}: ${res.status} from ${url}`,
    );
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  const actual = await sha256Hex(bytes);
  if (actual !== expected.toLowerCase()) {
    throw new Error(
      `Mere binary checksum mismatch for ${binaryName}: got ${actual}, want ${expected}`,
    );
  }
  await Deno.writeFile(binaryPath, bytes, { mode: 0o755 });
  return binaryPath;
}

/**
 * Host locations that do not exist inside the `mere shell` namespace. The
 * namespace shares /home, /var, /run, /dev and /mere with the host and takes
 * its system directories (/, /usr, /etc, /bin, ...) from the profile, so those
 * all work. It gives /tmp a private tmpfs, so host paths below /tmp are
 * missing, and /mnt, /sys and /boot are not part of it either.
 */
const UNREACHABLE_ROOTS = ["/mnt", "/sys", "/boot"] as const;

/** Whether an absolute, symlink-resolved path is known not to exist inside the namespace. */
export function isUnreachablePath(path: string): boolean {
  // /tmp itself is an empty tmpfs inside the namespace and works.
  if (path.startsWith("/tmp/")) return true;
  return UNREACHABLE_ROOTS.some((root) =>
    path === root || path.startsWith(`${root}/`)
  );
}

/**
 * Fail before any download when the working directory is known not to exist
 * inside the namespace, and say where to put it instead.
 */
export async function requireReachableWorkdir(workdir: string): Promise<void> {
  if (!workdir.startsWith("/")) {
    throw new Error(`workdir must be an absolute path: ${workdir}`);
  }
  let resolved: string;
  try {
    resolved = await Deno.realPath(workdir);
  } catch (error) {
    throw new Error(`workdir is not usable: ${workdir}: ${error}`);
  }
  if (!(await Deno.stat(resolved)).isDirectory) {
    throw new Error(`workdir is not a directory: ${workdir}`);
  }
  if (isUnreachablePath(resolved)) {
    throw new Error(
      `workdir ${resolved} does not exist inside the Mere shell: /tmp is a private tmpfs there, and /mnt, /sys and /boot are not mounted. Use a directory under /home, /var, or /run.`,
    );
  }
}

/** Select the physical Mere root, using `/` to share the host store. */
export function resolveMereRoot(
  configuredRoot: string,
  useHostStore: boolean,
  defaultRoot = "",
): string {
  if (!useHostStore) return configuredRoot || defaultRoot;
  if (configuredRoot !== "" && configuredRoot !== "/") {
    throw new Error(
      "useHostStore=true requires mereRoot to be empty or '/' because Mere exposes <root>/mere as /mere",
    );
  }
  return "/";
}

/** Ensure the root has a real store directory visible as /mere/store. */
export async function ensureRoot(
  mereRoot: string,
  mereBinary: string,
  signal?: AbortSignal,
): Promise<void> {
  const mereDir = mereRoot === "/" ? "/mere" : `${mereRoot}/mere`;
  const storeDir = `${mereDir}/store`;
  const configPath = `${mereDir}/config.kdl`;
  const keysDir = `${mereDir}/keys`;
  const keyPath = `${keysDir}/mere.pub`;

  let initializeStore = false;
  try {
    const stat = await Deno.lstat(storeDir);
    if (stat.isSymlink) {
      // Older versions of this extension linked the host store here. Remove
      // only the managed link so a later isolated invocation gets a real store.
      await Deno.remove(storeDir);
      initializeStore = true;
    } else if (!stat.isDirectory) {
      throw new Error(`${storeDir} is not a directory`);
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    initializeStore = true;
  }

  if (initializeStore) {
    const output = await runCommand(mereBinary, {
      args: ["--root", mereRoot, "store", "init"],
      stdout: "piped",
      stderr: "piped",
    }, signal);
    if (!output.success) {
      throw new Error(
        `mere store init failed: ${new TextDecoder().decode(output.stderr)}`,
      );
    }
    const stat = await Deno.lstat(storeDir);
    if (!stat.isDirectory || stat.isSymlink) {
      throw new Error(`${storeDir} was not initialized as a real directory`);
    }
  }

  try {
    await Deno.stat(configPath);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    const res = await fetch(CONFIG_URL, { signal });
    if (!res.ok) throw new Error(`Failed to fetch Mere config: ${res.status}`);
    await Deno.writeTextFile(configPath, await res.text());
  }
  try {
    await Deno.stat(keyPath);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    await Deno.mkdir(keysDir, { recursive: true });
    const res = await fetch(KEY_URL, { signal });
    if (!res.ok) {
      throw new Error(`Failed to fetch Mere repository key: ${res.status}`);
    }
    await Deno.writeFile(keyPath, new Uint8Array(await res.arrayBuffer()));
  }
}

/** The Mere profile text for a package list; a pinned version is exact. */
export function profileKdl(packages: PackageSpec[]): string {
  const packageLines = packages.map((pkg) =>
    typeof pkg === "string"
      ? `  package "${pkg}"`
      : `  package "${pkg.name}" version="${pkg.version}"`
  ).join("\n");
  return `profile {\n${packageLines}\n}\n`;
}

/**
 * Write the profile for `packages` to a file named after its content, and
 * return the path. Runs with different package lists never share a file, so
 * concurrent runs cannot build each other's shell; runs with the same list
 * write the same bytes. The file is written beside its final name and renamed
 * into place, so a reader never sees it half-written.
 */
export async function writeProfileKdl(
  dir: string,
  packages: PackageSpec[],
): Promise<string> {
  await Deno.mkdir(dir, { recursive: true });
  const text = profileKdl(packages);
  const digest = await sha256Hex(new TextEncoder().encode(text));
  const profilePath = `${dir}/profile-${digest.slice(0, 16)}.kdl`;
  const staging = `${profilePath}.${crypto.randomUUID()}.tmp`;
  try {
    await Deno.writeTextFile(staging, text);
    await Deno.rename(staging, profilePath);
  } catch (error) {
    await Deno.remove(staging).catch(() => {});
    throw error;
  }
  return profilePath;
}

/**
 * Cap UTF-8 output, keeping its start and its end: commands such as builds
 * print their failures and summary last.
 */
export function truncate(
  str: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const bytes = new TextEncoder().encode(str);
  if (bytes.length <= maxBytes) return { text: str, truncated: false };
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const head = Math.floor(maxBytes / 2);
  const tail = maxBytes - head;
  return {
    text: decoder.decode(bytes.slice(0, head)) +
      `\n... [${bytes.length - maxBytes} bytes truncated] ...\n` +
      decoder.decode(bytes.slice(bytes.length - tail)),
    truncated: true,
  };
}

/** Swamp model definition for verified, cancellable Mere shell execution. */
export const model = {
  type: "@jeremy/mere-shell",
  version: "2026.12.09.2",
  description:
    "Execute typed argv inside a verified, cancellable Mere Linux shell namespace.",
  globalArguments: GlobalArgsSchema,
  upgrades: [{
    toVersion: "2026.08.17.1",
    description:
      "Replace lossy command strings with argv, verify downloaded binaries, and propagate model cancellation.",
    upgradeAttributes: (
      old: Record<string, unknown>,
    ): Record<string, unknown> => ({
      ...old,
      mereSHA256: old.mereSHA256 ?? "",
    }),
  }, {
    toVersion: "2026.08.19.1",
    description:
      "Fix download URL from Codeberg to GitHub where Mere releases are published.",
    upgradeAttributes: (
      old: Record<string, unknown>,
    ): Record<string, unknown> => old,
  }, {
    toVersion: "2026.11.04.2",
    description:
      "Use Mere --root / to share the host store instead of creating a self-referential /mere/store symlink.",
    upgradeAttributes: (
      old: Record<string, unknown>,
    ): Record<string, unknown> => old,
  }, {
    toVersion: "2026.11.10.1",
    description:
      "Pin zod and constrain package names before writing the Mere profile. Global arguments unchanged.",
    upgradeAttributes: (
      old: Record<string, unknown>,
    ): Record<string, unknown> => old,
  }, {
    toVersion: "2026.11.13.1",
    description:
      "Fall back to the repo-local root when mereRoot is empty, so the host root is no longer used by accident. Global arguments unchanged.",
    upgradeAttributes: (
      old: Record<string, unknown>,
    ): Record<string, unknown> => old,
  }, {
    toVersion: "2026.11.13.2",
    description:
      "Reject a working directory the namespace cannot reach before any download, naming the directories that are shared. Global arguments unchanged.",
    upgradeAttributes: (
      old: Record<string, unknown>,
    ): Record<string, unknown> => old,
  }, {
    toVersion: "2026.11.13.3",
    description:
      "Narrow the working-directory check to locations known to be missing inside the namespace, so system paths such as / and /usr work again. Global arguments unchanged.",
    upgradeAttributes: (
      old: Record<string, unknown>,
    ): Record<string, unknown> => old,
  }, {
    toVersion: "2026.12.09.1",
    description:
      "Accept { name, version } package entries that pin an exact version, and keep the end of capped output. Global arguments unchanged.",
    upgradeAttributes: (
      old: Record<string, unknown>,
    ): Record<string, unknown> => old,
  }, {
    toVersion: "2026.12.09.2",
    description:
      "Write each package list's profile to its own content-named file, so concurrent runs cannot build each other's shell. Global arguments unchanged.",
    upgradeAttributes: (
      old: Record<string, unknown>,
    ): Record<string, unknown> => old,
  }],
  resources: {
    result: {
      description: "Command execution result with exit code and output",
      schema: ResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 50,
    },
  },
  methods: {
    run: {
      description:
        "Run an exact argv inside a Mere shell with specified packages available.",
      arguments: z.object({
        packages: z.array(PackageSpecSchema).describe(
          "Packages to make available in the shell: a name, or { name, version } to pin an exact version. A bare name resolves once, when the shell is first built, and Mere reuses that shell until the package list changes.",
        ),
        argv: z.array(z.string()).min(1).describe(
          "Exact command argv; argv[0] is the executable.",
        ),
        workdir: z.string().optional().describe(
          "Absolute working directory inside the namespace. Host paths below /tmp and under /mnt, /sys, and /boot do not exist there; use /home, /var, or /run.",
        ),
      }),
      // deno-lint-ignore no-explicit-any
      execute: async (args: Record<string, unknown>, context: any) => {
        const { packages, argv, workdir } = args as {
          packages: PackageSpec[];
          argv: string[];
          workdir?: string;
        };
        const globalArgs = context.globalArgs as {
          mereVersion: string;
          mereSHA256: string;
          mereRoot: string;
          useHostStore: boolean;
        };
        const start = performance.now();
        const repoDir = Deno.env.get("SWAMP_REPO_DIR") || Deno.cwd();
        let mereRoot = globalArgs.mereRoot ||
          `${repoDir}/.swamp/mere-shell/root`;
        try {
          if (workdir !== undefined) await requireReachableWorkdir(workdir);
          mereRoot = resolveMereRoot(
            globalArgs.mereRoot,
            globalArgs.useHostStore,
            `${repoDir}/.swamp/mere-shell/root`,
          );
          const version = await resolveVersion(
            globalArgs.mereVersion,
            context.signal,
          );
          const mereBinary = await ensureBinary(
            version,
            `${repoDir}/.swamp/mere-shell/bin`,
            globalArgs.mereSHA256,
            context.signal,
          );
          await ensureRoot(mereRoot, mereBinary, context.signal);
          const profilePath = await writeProfileKdl(
            `${repoDir}/.swamp/mere-shell/profiles`,
            packages,
          );
          const shellArgs = [
            "--root",
            mereRoot,
            "shell",
            profilePath,
            "--",
            ...argv,
          ];
          context.logger.info("Executing Mere shell argv: {args}", {
            args: shellArgs.join(" "),
          });
          const output = await runCommand(mereBinary, {
            args: shellArgs,
            stdout: "piped",
            stderr: "piped",
            cwd: workdir,
          }, context.signal);
          const stdout = truncate(
            new TextDecoder().decode(output.stdout),
            MAX_OUTPUT_BYTES,
          );
          const stderr = truncate(
            new TextDecoder().decode(output.stderr),
            MAX_OUTPUT_BYTES,
          );
          const result = {
            exitCode: output.code,
            stdout: stdout.text,
            stderr: stderr.text,
            truncated: stdout.truncated || stderr.truncated,
            durationMs: Math.round(performance.now() - start),
            mereVersion: version,
            mereRoot,
            packages,
            argv,
            success: output.success,
          };
          context.logger.info("Mere shell command completed", {
            exitCode: result.exitCode,
            durationMs: result.durationMs,
            success: result.success,
          });
          return {
            dataHandles: [
              await context.writeResource("result", "current", result),
            ],
          };
        } catch (error) {
          const result = {
            exitCode: -1,
            stdout: "",
            stderr: "",
            truncated: false,
            durationMs: Math.round(performance.now() - start),
            mereVersion: globalArgs.mereVersion,
            mereRoot,
            packages,
            argv,
            success: false,
            error: String(error),
          };
          context.logger.error("Mere shell command failed", {
            error: result.error,
          });
          return {
            dataHandles: [
              await context.writeResource("result", "current", result),
            ],
          };
        }
      },
    },
  },
};
