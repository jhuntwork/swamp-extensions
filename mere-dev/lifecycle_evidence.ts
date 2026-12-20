import { createHash } from "node:crypto";
import { basename, dirname, join, relative } from "node:path";
import { z } from "npm:zod@4.1.12";
import { discardTree, treeBytes } from "./lib/discard.ts";
import { runChecked } from "./lib/runner.ts";

const workflow = "@jeremy/mere-dev/recipe-candidate-validation";
const sha = z.string().regex(/^[0-9a-f]{64}$/);
const tree = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const absolute = z.string().startsWith("/");
const inputs = z.object({
  checkoutPath: absolute,
  recipe: z.string().regex(/^[a-z0-9][a-z0-9._+-]*\/[a-z0-9][a-z0-9._+-]*$/),
  mereBinaryPath: absolute,
});
const source = inputs.extend({
  tree,
  mereSha256: sha,
  workspace: absolute,
  buildCacheDir: absolute,
  hasSmoke: z.boolean(),
  arch: z.enum(["x86_64", "aarch64"]),
});
const artifact = z.object({
  fileName: z.string(),
  path: absolute,
  sha256: sha,
});
const stage = z.object({
  ok: z.literal(true),
  recipe: inputs.shape.recipe,
  recipePath: absolute,
  mereRoot: absolute,
});
const evidenceArgs = z.object({
  source,
  runId: z.string().uuid(),
  validation: stage,
  build: stage.extend({
    outputs: z.array(artifact).min(1),
    mereBinaryPath: absolute,
  }),
  smoke: z.object({
    ok: z.literal(true),
    resultsPath: absolute,
    packages: z.array(z.object({
      package: z.string().regex(/^[a-z0-9][a-z0-9._+-]*$/),
      archiveSha256: sha,
    })).min(1),
  }).nullable(),
});

const discardArgs = z.object({ workspace: absolute });

type Context = {
  signal?: AbortSignal;
  repoDir: string;
  extensionFile(path: string): string;
  logger?: { info(message: string, fields: Record<string, unknown>): void };
  writeResource(
    spec: string,
    name: string,
    attributes: unknown,
  ): Promise<unknown>;
};

const runnerFiles = [
  "candidate-probe",
  "candidate-smoke",
  "dinit-smoke",
  "prepare-root",
  "recipe-smoke",
];

async function digest(path: string) {
  const hash = createHash("sha256");
  const file = await Deno.open(path);
  for await (const chunk of file.readable) hash.update(chunk);
  return hash.digest("hex");
}

async function cleanTree(
  checkoutPath: string,
  signal?: AbortSignal,
): Promise<string> {
  const git = (args: string[]) =>
    runChecked("/usr/bin/git", ["-C", checkoutPath, ...args], {
      signal,
      clearEnv: true,
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      timeoutMs: 30_000,
    });
  const top = (await git(["rev-parse", "--show-toplevel"])).stdout.trim();
  if (await Deno.realPath(top) !== checkoutPath) {
    throw new Error("Use the root of the committed Mere Linux checkout");
  }
  const changes = await git([
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    "--ignored=matching",
    "--ignore-submodules=none",
  ]);
  if (changes.stdout.length) {
    throw new Error(
      "The attested checkout must have no modified, untracked or ignored files",
    );
  }
  return tree.parse((await git(["rev-parse", "HEAD^{tree}"])).stdout.trim());
}

/** Assemble the record only from successful results scoped by the workflow. */
export function lifecycleStatement(
  data: z.infer<typeof evidenceArgs>,
  workflowSha256: string,
  smokeMaterials?: {
    runnerSha256: string;
    dependencyManifestSha256: string;
  },
) {
  const { source: s, build, validation, smoke } = data;
  const recipePath = join(s.checkoutPath, "recipes", s.recipe, "recipe.kdl");
  for (const result of [validation, build]) {
    if (
      result.recipe !== s.recipe || result.recipePath !== recipePath ||
      result.mereRoot !== join(s.workspace, "root")
    ) {
      throw new Error(
        "Build and validation must come from this recipe and run root",
      );
    }
  }
  if (build.mereBinaryPath !== s.mereBinaryPath) {
    throw new Error("Build used a different Mere binary");
  }
  const names = new Set<string>();
  const subject = build.outputs.map((archive) => {
    if (
      names.has(archive.fileName) ||
      basename(archive.path) !== archive.fileName ||
      !archive.path.startsWith(
        join(build.mereRoot, "mere", "dev", "outputs") + "/",
      )
    ) {
      throw new Error("Expected unique archives from the run's build root");
    }
    names.add(archive.fileName);
    return { name: archive.fileName, digest: { sha256: archive.sha256 } };
  });
  let smokeClaim: Record<string, unknown> = { status: "not-required" };
  if (s.hasSmoke) {
    if (!smoke || !smokeMaterials) {
      throw new Error("Declared smoke test has no passing evidence");
    }
    // Every build output is a package the smoke test installed and checked.
    // Package names come from the smoke record, which took them from the
    // signed repository metadata; archives are matched to subjects by digest.
    const names = new Set(smoke.packages.map((item) => item.package));
    const digests = new Set(smoke.packages.map((item) => item.archiveSha256));
    const byDigest = new Map(subject.map((archive) => [
      archive.digest.sha256,
      archive,
    ]));
    if (
      names.size !== smoke.packages.length ||
      digests.size !== smoke.packages.length ||
      byDigest.size !== subject.length ||
      smoke.packages.length !== subject.length ||
      smoke.packages.some((item) =>
        !byDigest.get(item.archiveSha256)?.name.startsWith(`${item.package}-`)
      )
    ) {
      throw new Error("Smoke did not test every recorded build output");
    }
    smokeClaim = {
      status: "passed",
      runner: "recipe-smoke",
      packages: [...smoke.packages]
        .sort((a, b) => a.package < b.package ? -1 : 1)
        .map((item) => ({
          package: item.package,
          archive: byDigest.get(item.archiveSha256)!.name,
          archiveSha256: item.archiveSha256,
        })),
      ...smokeMaterials,
    };
  } else if (smoke) {
    throw new Error("Unexpected smoke evidence for an undeclared recipe");
  }
  return {
    _type: "https://in-toto.io/Statement/v1",
    predicateType: "https://merelinux.org/attestation/recipe-lifecycle/v1",
    subject,
    predicate: {
      repository: "jhuntwork/merelinux",
      tree: s.tree,
      recipe: s.recipe,
      arch: s.arch,
      workflow: {
        name: workflow,
        sha256: sha.parse(workflowSha256),
        runId: data.runId,
      },
      validation: "passed",
      build: "passed",
      checks: {},
      smoke: smokeClaim,
      mereSha256: s.mereSha256,
    },
  };
}

export const extension = {
  type: "@jeremy/mere-dev",
  resources: {
    lifecycleSource: {
      description: "Committed source identity and dedicated development root",
      schema: source,
      lifetime: "7d",
      garbageCollection: 5,
    },
    lifecycleStatement: {
      description:
        "Unsigned statement derived from successful validation and candidate records",
      schema: z.object({
        path: absolute,
        bundlePath: absolute,
        tree,
        workflowSha256: sha,
      }),
      lifetime: "7d",
      garbageCollection: 5,
    },
    lifecycleCleanup: {
      description:
        "The private build root removed after a statement was signed",
      schema: z.object({
        workspace: absolute,
        removedBytes: z.number().int().nonnegative(),
      }),
      lifetime: "7d",
      garbageCollection: 5,
    },
  },
  methods: [{
    discardLifecycleRoot: {
      description:
        "Remove the private Mere root a lifecycle validation built in, once its statement is signed. The statement, bundle and smoke evidence stay. Only the root of a run-* workspace under .swamp/mere-dev/lifecycle is removed.",
      arguments: discardArgs,
      execute: async (
        args: z.infer<typeof discardArgs>,
        ctx: Context,
      ) => {
        const parent = join(ctx.repoDir, ".swamp", "mere-dev", "lifecycle");
        if (
          dirname(args.workspace) !== parent ||
          !/^run-[A-Za-z0-9]+$/.test(basename(args.workspace))
        ) {
          throw new Error(
            `${args.workspace} is not a lifecycle run workspace of this repository`,
          );
        }
        const root = join(args.workspace, "root");
        const removedBytes = await treeBytes(root, ctx.signal).catch(() => 0);
        await discardTree(root);
        ctx.logger?.info("Removed the private build root of {workspace}", {
          workspace: args.workspace,
        });
        const handle = await ctx.writeResource(
          "lifecycleCleanup",
          "lifecycle-cleanup",
          { workspace: args.workspace, removedBytes },
        );
        return { dataHandles: [handle] };
      },
    },
    inspectLifecycleSource: {
      description:
        "Record a clean committed recipe tree and reserve its run-local workspace",
      arguments: inputs,
      execute: async (args: z.infer<typeof inputs>, ctx: Context) => {
        ctx.logger?.info("Checking committed source for {recipe}", {
          recipe: args.recipe,
        });
        if (Deno.build.os !== "linux") {
          throw new Error("Mere lifecycle validation requires Linux");
        }
        const arch = Deno.build.arch === "x86_64"
          ? "x86_64"
          : Deno.build.arch === "aarch64"
          ? "aarch64"
          : null;
        if (!arch) throw new Error("Unsupported lifecycle architecture");
        const checkoutPath = await Deno.realPath(args.checkoutPath);
        const recipeDir = await Deno.realPath(
          join(checkoutPath, "recipes", args.recipe),
        );
        if (relative(checkoutPath, recipeDir) !== `recipes/${args.recipe}`) {
          throw new Error("Expected an in-tree recipe directory");
        }
        const recipe = await Deno.lstat(join(recipeDir, "recipe.kdl"));
        if (!recipe.isFile) throw new Error("Expected a regular recipe.kdl");
        let hasSmoke = false;
        try {
          if (!(await Deno.lstat(join(recipeDir, "smoke.json"))).isFile) {
            throw new Error("Expected a regular smoke.json");
          }
          hasSmoke = true;
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
        }
        if (hasSmoke && arch !== "x86_64") {
          throw new Error("Declared QEMU smoke requires x86_64");
        }
        const gitTree = await cleanTree(checkoutPath, ctx.signal);
        const mereBinaryPath = await Deno.realPath(args.mereBinaryPath);
        const mereSha256 = await digest(mereBinaryPath);
        const parent = join(ctx.repoDir, ".swamp", "mere-dev", "lifecycle");
        await Deno.mkdir(parent, { recursive: true, mode: 0o700 });
        const workspace = await Deno.makeTempDir({
          dir: parent,
          prefix: "run-",
        });
        // Roots are private and removed after signing. The build cache is not:
        // Mere keys it by content, so every run's root links the same directory
        // and a rerun restores what an earlier run completed.
        const buildCacheDir = join(
          ctx.repoDir,
          ".swamp",
          "mere-dev",
          "cache",
        );
        const handle = await ctx.writeResource(
          "lifecycleSource",
          "lifecycle-source",
          {
            ...args,
            checkoutPath,
            mereBinaryPath,
            tree: gitTree,
            arch,
            workspace,
            buildCacheDir,
            hasSmoke,
            mereSha256,
          },
        );
        ctx.logger?.info("Recorded source tree {tree} for {recipe}", {
          tree: gitTree,
          recipe: args.recipe,
        });
        return { dataHandles: [handle] };
      },
    },
    prepareLifecycleStatement: {
      description:
        "Write a detached statement after checking source and successful same-run build and smoke evidence",
      arguments: evidenceArgs,
      execute: async (data: z.infer<typeof evidenceArgs>, ctx: Context) => {
        const s = data.source;
        ctx.logger?.info("Preparing lifecycle evidence for {recipe}", {
          recipe: s.recipe,
        });
        if (
          await cleanTree(s.checkoutPath, ctx.signal) !== s.tree ||
          await digest(s.mereBinaryPath) !== s.mereSha256
        ) {
          throw new Error(
            "Source tree or Mere binary changed during validation",
          );
        }
        const fingerprint = sha.parse(
          (await Deno.readTextFile(
            ctx.extensionFile("lifecycle-workflow-sha256.txt"),
          )).trim(),
        );
        let smokeMaterials;
        if (data.smoke) {
          const lines = await Promise.all(runnerFiles.map(async (file) => {
            const path = `test/qemu/${file}`;
            return `${await digest(join(s.checkoutPath, path))}  ${path}\n`;
          }));
          const snapshot = join(
            data.smoke.resultsPath,
            "..",
            "dependency-snapshot",
            "SHA256SUMS",
          );
          smokeMaterials = {
            runnerSha256: createHash("sha256").update(lines.join("")).digest(
              "hex",
            ),
            dependencyManifestSha256: await digest(snapshot),
          };
        }
        const statement = lifecycleStatement(data, fingerprint, smokeMaterials);
        for (const archive of data.build.outputs) {
          if (await digest(archive.path) !== archive.sha256) {
            throw new Error(`Build archive changed: ${archive.fileName}`);
          }
        }
        const path = join(s.workspace, "statement.json");
        await Deno.writeTextFile(
          path,
          JSON.stringify(statement, null, 2) + "\n",
          { createNew: true, mode: 0o600 },
        );
        const handle = await ctx.writeResource(
          "lifecycleStatement",
          "lifecycle-statement",
          {
            path,
            bundlePath: join(s.workspace, "bundle.json"),
            tree: s.tree,
            workflowSha256: fingerprint,
          },
        );
        ctx.logger?.info("Prepared lifecycle statement for {tree}", {
          tree: s.tree,
        });
        return { dataHandles: [handle] };
      },
    },
  }],
};
