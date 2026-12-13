// ABOUTME: Reports which Mere release swamp behaviors use and approves new ones.
// ABOUTME: A release is approved only after a canary recipe validates and builds.
// deno-lint-ignore-file no-import-prefix
import { z } from "npm:zod@4.4.3";

const RecipeName = z.string().regex(
  /^[a-z0-9][a-z0-9._+-]*\/[a-z0-9][a-z0-9._+-]*$/i,
  "recipe must be <category>/<name>, for example core/autoconf",
);

const GlobalArgsSchema = z.object({
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/).default("jhuntwork/mere")
    .describe("GitHub repository whose releases publish Mere binaries."),
  behaviors: z.array(z.string().min(1)).default([]).describe(
    "Behaviors whose last-used Mere version the check reports.",
  ),
  validationBehavior: z.string().min(1).default("merelinux-recipe-validation")
    .describe(
      "The @jeremy/mere-dev behavior that validates and builds the canary.",
    ),
  canaryRecipe: RecipeName.default("core/autoconf").describe(
    "Recipe validated and built with a release before it is approved.",
  ),
  canaryCheckout: z.string().refine((p) => p.startsWith("/"), {
    message: "canaryCheckout must be an absolute path",
  }).describe(
    "A merelinux git checkout. The bump builds the canary from a detached worktree of its origin/main, made beside it and removed afterwards.",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const VersionSchema = z.string().regex(
  /^\d+\.\d+\.\d+$/,
  "a Mere version is MAJOR.MINOR.PATCH",
);

/** An approved Mere release, written by `bump` and read by tracking definitions. */
export const ApprovedSchema = z.object({
  version: VersionSchema,
  sha256: z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/)).describe(
    "SHA-256 of each release binary, by architecture.",
  ),
  approvedAt: z.string(),
  canary: z.object({
    recipe: z.string(),
    validated: z.boolean(),
    built: z.boolean(),
  }),
});
/** An approved Mere release. */
export type Approved = z.infer<typeof ApprovedSchema>;

const BehaviorPinSchema = z.object({
  name: z.string(),
  lastUsed: z.string().optional().describe(
    "The Mere version in the behavior's newest result, if it has one.",
  ),
});

/** What `check` reports: latest and approved releases and each behavior's last-used version. */
export const PinReportSchema = z.object({
  latest: z.string(),
  approved: z.string().optional(),
  behind: z.boolean().describe(
    "The approved release is older than the latest.",
  ),
  behaviors: z.array(BehaviorPinSchema),
  checkedAt: z.string(),
});
/** A pin report written by `check`. */
export type PinReport = z.infer<typeof PinReportSchema>;

/** Compares MAJOR.MINOR.PATCH versions. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

/** Reads the `mere-<version>-linux-<arch>` digests from a SHA256SUMS file. */
export function binaryDigests(
  sums: string,
  version: string,
): Record<string, string> {
  const digests: Record<string, string> = {};
  const prefix = `mere-${version}-linux-`;
  for (const line of sums.split("\n")) {
    const m = /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(line.trim());
    if (m && m[2].startsWith(prefix)) {
      digests[m[2].slice(prefix.length)] = m[1];
    }
  }
  if (Object.keys(digests).length === 0) {
    throw new Error(`SHA256SUMS lists no binaries for Mere ${version}`);
  }
  return digests;
}

/** The newest Mere version a behavior's records name, if any. */
export function lastUsedVersion(
  records: { attributes?: unknown }[],
): string | undefined {
  let newest: string | undefined;
  for (const record of records) {
    const v = (record.attributes as { mereVersion?: unknown } | undefined)
      ?.mereVersion;
    if (typeof v !== "string" || !VersionSchema.safeParse(v).success) continue;
    if (newest === undefined || compareVersions(v, newest) > 0) newest = v;
  }
  return newest;
}

async function fetchText(url: string, signal?: AbortSignal): Promise<string> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`GET ${url} failed: ${res.status}`);
  return await res.text();
}

async function latestRelease(
  repository: string,
  signal?: AbortSignal,
): Promise<string> {
  const body = JSON.parse(
    await fetchText(
      `https://api.github.com/repos/${repository}/releases/latest`,
      signal,
    ),
  );
  return VersionSchema.parse(String(body.tag_name ?? "").replace(/^v/, ""));
}

async function git(args: string[], signal?: AbortSignal): Promise<string> {
  const out = await new Deno.Command("git", {
    args,
    stdout: "piped",
    stderr: "piped",
    signal,
  }).output();
  if (!out.success) {
    throw new Error(
      `git ${args.join(" ")} failed: ${
        new TextDecoder().decode(out.stderr).trim()
      }`,
    );
  }
  return new TextDecoder().decode(out.stdout).trim();
}

/** The `@jeremy/mere-pins` behavior type: `check` and `bump`. */
export const model = {
  type: "@jeremy/mere-pins",
  version: "2026.12.09.1",
  description:
    "Report which Mere release swamp behaviors use, and approve releases for tracking behaviors after a canary build.",
  globalArguments: GlobalArgsSchema,
  resources: {
    approved: {
      description:
        "The approved Mere release. Tracking behaviors read their mereVersion and mereSHA256 from it.",
      schema: ApprovedSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    report: {
      description:
        "Latest release, approved release, and each behavior's last-used version.",
      schema: PinReportSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
  },
  methods: {
    check: {
      description:
        "Compare the approved release with the latest one and report the Mere version each listed behavior last ran with. Changes nothing.",
      arguments: z.object({}),
      // deno-lint-ignore no-explicit-any
      execute: async (_args: Record<string, unknown>, context: any) => {
        const g: GlobalArgs = GlobalArgsSchema.parse(context.globalArgs);
        const latest = await latestRelease(g.repository, context.signal);
        const approved = (await context.readResource("approved")) as
          | Approved
          | null;
        const behaviors = [];
        for (const name of g.behaviors) {
          const records = await context.readModelData(name);
          behaviors.push({ name, lastUsed: lastUsedVersion(records) });
        }
        const report: PinReport = {
          latest,
          approved: approved?.version,
          behind: !approved || compareVersions(approved.version, latest) < 0,
          behaviors,
          checkedAt: new Date().toISOString(),
        };
        context.logger?.info(
          "Mere {latest} is the latest release; approved: {approved}",
          { latest, approved: approved?.version ?? "none" },
        );
        for (const b of behaviors) {
          context.logger?.info("{name} last ran with Mere {version}", {
            name: b.name,
            version: b.lastUsed ?? "(no results)",
          });
        }
        return {
          dataHandles: [
            await context.writeResource("report", "report", report),
          ],
        };
      },
    },
    bump: {
      description:
        "Validate and build the canary recipe with a Mere release, then record it as approved. Defaults to the latest release; nothing is recorded if the canary fails.",
      arguments: z.object({
        version: VersionSchema.optional().describe(
          "Release to approve. Defaults to the latest.",
        ),
      }),
      // deno-lint-ignore no-explicit-any
      execute: async (args: Record<string, unknown>, context: any) => {
        const g: GlobalArgs = GlobalArgsSchema.parse(context.globalArgs);
        const version = (args.version as string | undefined) ??
          await latestRelease(g.repository, context.signal);
        const sums = await fetchText(
          `https://github.com/${g.repository}/releases/download/v${version}/SHA256SUMS`,
          context.signal,
        );
        const sha256 = binaryDigests(sums, version);

        await git(
          ["-C", g.canaryCheckout, "fetch", "-q", "origin", "main"],
          context.signal,
        );
        const parent = g.canaryCheckout.replace(/\/+$/, "").replace(
          /\/[^/]+$/,
          "",
        );
        const worktree = `${parent}/.mere-pins-canary-${
          crypto.randomUUID().slice(0, 8)
        }`;
        await git(
          [
            "-C",
            g.canaryCheckout,
            "worktree",
            "add",
            "-q",
            "--detach",
            worktree,
            "origin/main",
          ],
          context.signal,
        );
        try {
          const call = (method: string, extra: Record<string, unknown> = {}) =>
            context.runModel({
              definition: g.validationBehavior,
              method,
              arguments: {
                mereVersion: version,
                recipe: g.canaryRecipe,
                checkoutPath: worktree,
                ...extra,
              },
            });
          context.logger?.info("Validating {recipe} with Mere {version}", {
            recipe: g.canaryRecipe,
            version,
          });
          const validated = await call("validate");
          if (!validated.ok) {
            throw new Error(
              `Mere ${version} failed to validate ${g.canaryRecipe}: ${validated.error.message}`,
            );
          }
          context.logger?.info("Building {recipe} with Mere {version}", {
            recipe: g.canaryRecipe,
            version,
          });
          const built = await call("build");
          if (!built.ok) {
            throw new Error(
              `Mere ${version} failed to build ${g.canaryRecipe}: ${built.error.message}`,
            );
          }
        } finally {
          await git([
            "-C",
            g.canaryCheckout,
            "worktree",
            "remove",
            "--force",
            worktree,
          ])
            .catch((error) =>
              context.logger?.warn(
                "Could not remove canary worktree {path}: {error}",
                {
                  path: worktree,
                  error: String(error),
                },
              )
            );
        }
        const approved: Approved = {
          version,
          sha256,
          approvedAt: new Date().toISOString(),
          canary: { recipe: g.canaryRecipe, validated: true, built: true },
        };
        context.logger?.info("Approved Mere {version}", { version });
        return {
          dataHandles: [
            await context.writeResource("approved", "approved", approved),
          ],
        };
      },
    },
  },
};
