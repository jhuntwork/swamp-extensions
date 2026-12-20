import { join } from "node:path";
import { z } from "npm:zod@4.1.12";

const repository = "jhuntwork/merelinux";
const oid = z.string().regex(/^[0-9a-f]{40}$/);
const recipeName = z.string().regex(
  /^[a-z0-9][a-z0-9._+-]*\/[a-z0-9][a-z0-9._+-]*$/,
);
const absolute = z.string().startsWith("/");
const transport = z.object({
  path: absolute,
  ref: z.string(),
  head: oid,
  tree: oid,
  alreadyPublished: z.boolean(),
});
const remoteUrl = `https://github.com/${repository}.git`;
const changedPaths = z.object({
  entries: z.array(z.object({ status: z.string(), path: z.string() })),
});
type Context = {
  signal?: AbortSignal;
  repoDir: string;
  logger: { info(message: string, fields: Record<string, unknown>): void };
  writeResource(spec: string, name: string, value: unknown): Promise<unknown>;
};

/** Fixed local Git and verifier commands. Never interpret their arguments as shell source. */
async function command(
  executable: string,
  args: string[],
  ctx: Context,
): Promise<string> {
  const timeout = AbortSignal.timeout(45_000);
  // swamp-quality-ignore deno-command
  const result = await new Deno.Command(executable, {
    args,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    signal: ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout,
    clearEnv: true,
    env: {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  }).output();
  if (!result.success) {
    throw new Error(
      `${executable} failed: ${
        new TextDecoder().decode(result.stderr).slice(-4000).trim()
      }`,
    );
  }
  return new TextDecoder().decode(result.stdout);
}

async function cleanHead(path: string, ctx: Context) {
  if (
    await command("/usr/bin/git", [
      "-C",
      path,
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
      "--ignored=matching",
    ], ctx)
  ) {
    throw new Error("Evidence must describe a clean committed checkout");
  }
  const [head, tree] = (await command(
    "/usr/bin/git",
    ["-C", path, "log", "-1", "--format=%H%n%T"],
    ctx,
  )).trim().split("\n");
  return { head: oid.parse(head), tree: oid.parse(tree) };
}

/**
 * Parse `git status --porcelain=v1 -z`, which lists every untracked file
 * when run with `--untracked-files=all`. A rename or copy carries two paths;
 * both are returned, because a scope check must allow both.
 */
export function parseStatus(output: string): z.infer<typeof changedPaths> {
  const entries: { status: string; path: string }[] = [];
  const fields = output.split("\0");
  if (fields.pop() !== "") {
    throw new Error("Expected NUL-terminated git status output");
  }
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (field.length < 4 || field[2] !== " ") {
      throw new Error(`Unexpected git status entry: ${field}`);
    }
    const status = field.slice(0, 2);
    entries.push({ status, path: field.slice(3) });
    if (status.includes("R") || status.includes("C")) {
      const original = fields[++i];
      if (!original) throw new Error("Rename entry is missing its source path");
      entries.push({ status, path: original });
    }
  }
  return { entries };
}

/** Every changed path in the checkout, with untracked directories expanded to their files. */
export async function changes(path: string, ctx: Context) {
  return parseStatus(
    await command("/usr/bin/git", [
      "-C",
      path,
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
    ], ctx),
  );
}

/** The ref is transport only; the caller must verify the signature and scope first. */
export function reference(tree: string, recipe: string): string {
  return `refs/attestations/${oid.parse(tree)}/${
    recipeName.parse(recipe)
  }/x86_64`;
}

// Limit before reading verifier inputs, which arrive from a signed producer.
async function boundedCopy(source: string, destination: string) {
  using file = await Deno.open(source);
  const stat = await file.stat();
  if (!stat.isFile || stat.size < 1 || stat.size > 65536) {
    throw new Error("Expected a regular evidence file of at most 64 KiB");
  }
  const buffer = new Uint8Array(65537);
  let count = 0;
  while (count < buffer.length) {
    const n = await file.read(buffer.subarray(count));
    if (n === null) break;
    count += n;
  }
  if (!count || count >= buffer.length) {
    throw new Error("Evidence size changed or exceeds the limit");
  }
  await Deno.writeFile(destination, buffer.subarray(0, count), {
    createNew: true,
    mode: 0o600,
  });
}

async function remoteMatches(
  path: string,
  ref: string,
  ctx: Context,
): Promise<boolean> {
  const git = (args: string[]) =>
    command("/usr/bin/git", ["-C", path, ...args], ctx);
  if (!(await git(["ls-remote", remoteUrl, ref])).trim()) return false;
  await git(["fetch", "--no-tags", "--depth=1", remoteUrl, ref]);
  for (const file of ["statement.json", "bundle.json"]) {
    const object = `FETCH_HEAD:${file}`;
    const length = Number((await git(["cat-file", "-s", object])).trim());
    if (
      !Number.isSafeInteger(length) || length < 1 || length > 65536 ||
      await git(["show", object]) !== await Deno.readTextFile(join(path, file))
    ) {
      throw new Error(
        "Evidence ref already has different contents; refusing to replace it",
      );
    }
  }
  return true;
}

/** Extend Mere development with policy-verified evidence transport and head checks. */
const packageName = z.string().regex(/^[a-z0-9][a-z0-9._+-]*$/);

/**
 * The packages a smoke declaration checks: its checks, or the one top-level
 * check of a recipe that builds one package.
 */
export function smokePackages(spec: unknown): Set<string> {
  const declaration = z.record(z.string(), z.unknown()).parse(spec);
  const checks = z.array(z.object({ package: packageName }).passthrough())
    .min(1).parse(
      "checks" in declaration ? declaration.checks : [declaration],
    );
  return new Set(checks.map((check) => check.package));
}

export const extension = {
  type: "@jeremy/mere-dev",
  resources: {
    evidenceTransport: {
      description: "Verified detached Git transport and exact checked head",
      schema: transport,
      lifetime: "7d",
      garbageCollection: 5,
    },
    evidenceHead: {
      description: "Clean head matches the one selected for the attestation",
      schema: transport.pick({ head: true, tree: true }),
      lifetime: "7d",
      garbageCollection: 5,
    },
    changedPaths: {
      description: "Every changed path in a checkout, one entry per file",
      schema: changedPaths,
      lifetime: "7d",
      garbageCollection: 5,
    },
  },
  methods: [{
    inspectChanges: {
      description:
        "List every changed path in a checkout, expanding untracked directories to their files, so a scope check sees each file",
      arguments: z.object({ checkoutPath: absolute }),
      execute: async (
        { checkoutPath }: { checkoutPath: string },
        ctx: Context,
      ) => {
        const result = await changes(checkoutPath, ctx);
        ctx.logger.info("Found {count} changed paths", {
          count: result.entries.length,
        });
        return {
          dataHandles: [
            await ctx.writeResource("changedPaths", "changed-paths", result),
          ],
        };
      },
    },
    stageEvidenceTransport: {
      description:
        "Verify a detached recipe proof with protected-base policy and stage its two files in a private Git repository",
      arguments: z.object({
        checkoutPath: absolute,
        recipe: recipeName,
        statement: absolute,
        bundle: absolute,
        cosignBinary: absolute,
      }),
      execute: async (
        { checkoutPath, recipe, statement, bundle, cosignBinary }: {
          checkoutPath: string;
          recipe: string;
          statement: string;
          bundle: string;
          cosignBinary: string;
        },
        ctx: Context,
      ) => {
        ctx.logger.info("Staging signed evidence for {recipe}", { recipe });
        const identity = await cleanHead(checkoutPath, ctx);
        const origin = (await command("/usr/bin/git", [
          "-C",
          checkoutPath,
          "remote",
          "get-url",
          "origin",
        ], ctx)).trim();
        if (
          ![
            remoteUrl,
            `https://github.com/${repository}`,
            `git@github.com:${repository}.git`,
          ].includes(origin)
        ) {
          throw new Error(
            "Expected a checkout of the canonical Mere Linux origin",
          );
        }
        const parent = join(ctx.repoDir, ".swamp", "mere-evidence-delivery");
        await Deno.mkdir(parent, { recursive: true, mode: 0o700 });
        const path = await Deno.makeTempDir({
          dir: parent,
          prefix: "evidence-",
        });
        const policyDir = await Deno.makeTempDir({
          prefix: "mere-proof-policy-",
        });
        let kept = false;
        try {
          const git = (args: string[]) =>
            command("/usr/bin/git", ["-C", checkoutPath, ...args], ctx);
          // The delivery workflow fetches origin before calling this method.
          // Use its protected main objects, never a verifier from the PR tree.
          const policyRef = oid.parse(
            (await git(["rev-parse", "refs/remotes/origin/main"])).trim(),
          );
          const liveMain =
            (await git(["ls-remote", remoteUrl, "refs/heads/main"])).trim();
          if (liveMain !== `${policyRef}\trefs/heads/main`) {
            throw new Error(
              "Local policy does not match canonical main; fetch and retry",
            );
          }
          for (
            const [source, dest] of [
              ["test/verify-recipe-attestation.py", "verify.py"],
              ["test/recipe-attestation-policy/policy.json", "policy.json"],
              [
                "test/recipe-attestation-policy/maintainer.pub",
                "maintainer.pub",
              ],
            ]
          ) {
            await Deno.writeTextFile(
              join(policyDir, dest),
              await git(["show", `${policyRef}:${source}`]),
            );
          }
          const policy = z.object({
            repository: z.literal(repository),
            architecture: z.literal("x86_64"),
            workflow: z.string().min(1),
            workflowSha256: z.string().regex(/^[0-9a-f]{64}$/),
          }).parse(
            JSON.parse(await Deno.readTextFile(join(policyDir, "policy.json"))),
          );
          const smokePath = `recipes/${recipe}/smoke.json`;
          // A declared smoke test checks every package the recipe builds.
          const checkedAt = async (rev: string) => {
            const entry = await git(["ls-tree", rev, "--", smokePath]);
            if (!entry) return undefined;
            if (!/^100(?:644|755) blob /.test(entry)) {
              throw new Error(`Expected a regular ${smokePath}`);
            }
            return smokePackages(
              JSON.parse(await git(["show", `${rev}:${smokePath}`])),
            );
          };
          const basePackages = await checkedAt(policyRef);
          const headPackages = await checkedAt(identity.head);
          if (basePackages && !headPackages) {
            throw new Error(
              "The protected base smoke requirement cannot be removed",
            );
          }
          const dropped = [...basePackages ?? []].filter((name) =>
            !headPackages!.has(name)
          );
          if (dropped.length) {
            throw new Error(
              `The protected base smoke checks ${
                dropped.join(", ")
              }; that coverage cannot be dropped`,
            );
          }
          const record = join(path, "statement.json");
          const signature = join(path, "bundle.json");
          await boundedCopy(statement, record);
          await boundedCopy(bundle, signature);
          await command("/usr/bin/python3", [
            join(policyDir, "verify.py"),
            "--cosign",
            cosignBinary,
            "--public-key",
            join(policyDir, "maintainer.pub"),
            "--statement",
            record,
            "--bundle",
            signature,
            "--repository",
            policy.repository,
            "--tree",
            identity.tree,
            "--recipe",
            recipe,
            "--arch",
            policy.architecture,
            "--workflow",
            policy.workflow,
            "--workflow-sha256",
            policy.workflowSha256,
            headPackages ? "--smoke-required" : "--no-smoke-required",
          ], ctx);
          await command("/usr/bin/git", [
            "init",
            "--quiet",
            "-b",
            "evidence",
            path,
          ], ctx);
          const ref = reference(identity.tree, recipe);
          const alreadyPublished = await remoteMatches(path, ref, ctx);
          const handle = await ctx.writeResource(
            "evidenceTransport",
            "evidence-transport",
            { path, ref, ...identity, alreadyPublished },
          );
          kept = true;
          ctx.logger.info("Verified evidence for {head}; staged {ref}", {
            head: identity.head,
            ref,
          });
          return { dataHandles: [handle] };
        } finally {
          await Deno.remove(policyDir, { recursive: true });
          if (!kept) await Deno.remove(path, { recursive: true });
        }
      },
    },
    confirmEvidencePublished: {
      description:
        "Require the remote ref to contain the exact staged statement and bundle before notification or delivery",
      arguments: z.object({ staged: transport, recipe: recipeName }),
      execute: async (
        { staged, recipe }: {
          staged: z.infer<typeof transport>;
          recipe: string;
        },
        ctx: Context,
      ) => {
        if (
          staged.ref !== reference(staged.tree, recipe) ||
          !await remoteMatches(staged.path, staged.ref, ctx)
        ) {
          throw new Error("Expected published evidence at the canonical ref");
        }
        ctx.logger.info("Confirmed remote attestation {ref}", {
          ref: staged.ref,
        });
        return { dataHandles: [] };
      },
    },
    checkEvidenceHead: {
      description:
        "Refuse delivery if the clean checkout differs from the checked commit and tree",
      arguments: z.object({
        checkoutPath: absolute,
        head: oid,
        tree: oid,
        branch: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/),
      }),
      execute: async (
        args: {
          checkoutPath: string;
          head: string;
          tree: string;
          branch: string;
        },
        ctx: Context,
      ) => {
        const actual = await cleanHead(args.checkoutPath, ctx);
        const branch = (await command("/usr/bin/git", [
          "-C",
          args.checkoutPath,
          "branch",
          "--show-current",
        ], ctx)).trim();
        if (
          actual.head !== args.head || actual.tree !== args.tree ||
          branch !== args.branch
        ) {
          throw new Error(
            "Delivery checkout no longer matches the attested head and branch",
          );
        }
        ctx.logger.info("Delivery checkout still matches {head}", {
          head: actual.head,
        });
        return {
          dataHandles: [
            await ctx.writeResource("evidenceHead", "evidence-head", actual),
          ],
        };
      },
    },
  }],
};
