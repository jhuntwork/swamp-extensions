import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.19";
import { createHash } from "node:crypto";
import { lifecycleStatement } from "./lifecycle_evidence.ts";

const hash = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest("hex");

Deno.test("approved lifecycle fingerprint covers the workflow and implementation inputs", async () => {
  const files = [
    "candidate_smoke.ts",
    "lifecycle_evidence.ts",
    "manifest.yaml",
    "mod.ts",
    "recipe-candidate-validation.yaml",
  ];
  for await (const entry of Deno.readDir(new URL("./lib", import.meta.url))) {
    if (
      entry.isFile && entry.name.endsWith(".ts") &&
      !entry.name.endsWith("_test.ts")
    ) files.push(`lib/${entry.name}`);
  }
  const lines = await Promise.all(
    files.sort().map(async (file) =>
      `${hash(await Deno.readFile(new URL(file, import.meta.url)))}  ${file}\n`
    ),
  );
  assertEquals(
    hash(lines.join("")),
    (await Deno.readTextFile(
      new URL("./lifecycle-workflow-sha256.txt", import.meta.url),
    )).trim(),
  );
});

function fixture(hasSmoke: boolean) {
  const root = "/tmp/run/root";
  const fileName = `htop-3.5.3-1-x86_64-${"a".repeat(64)}.pkg.tar.zst`;
  const stage = {
    ok: true as const,
    recipe: "extra/htop",
    recipePath: "/repo/recipes/extra/htop/recipe.kdl",
    mereRoot: root,
  };
  return {
    source: {
      checkoutPath: "/repo",
      recipe: stage.recipe,
      mereBinaryPath: "/bin/mere",
      tree: "b".repeat(40),
      mereSha256: "c".repeat(64),
      workspace: "/tmp/run",
      hasSmoke,
      arch: "x86_64" as const,
    },
    runId: "12345678-1234-1234-1234-123456789abc",
    validation: stage,
    build: {
      ...stage,
      mereBinaryPath: "/bin/mere",
      outputs: [
        {
          fileName,
          path: `${root}/mere/dev/outputs/htop/${fileName}`,
          sha256: "d".repeat(64),
        },
      ],
    },
    smoke: hasSmoke
      ? {
        ok: true as const,
        resultsPath: "/tmp/results",
        archiveSha256: "d".repeat(64),
      }
      : null,
  };
}

Deno.test("lifecycle evidence binds installed smoke to a build output and refuses mismatches", () => {
  const data = fixture(true);
  const materials = {
    runnerSha256: "e".repeat(64),
    dependencyManifestSha256: "f".repeat(64),
  };
  const result = lifecycleStatement(data, "1".repeat(64), materials);
  assertEquals(
    result.predicate.smoke.archiveSha256,
    result.subject[0].digest.sha256,
  );
  assertThrows(
    () => lifecycleStatement({ ...data, smoke: null }, "1".repeat(64)),
    Error,
    "no passing evidence",
  );
  assertThrows(
    () =>
      lifecycleStatement(
        { ...data, smoke: { ...data.smoke!, archiveSha256: "0".repeat(64) } },
        "1".repeat(64),
        materials,
      ),
    Error,
    "exactly one",
  );
  assertThrows(
    () =>
      lifecycleStatement(
        { ...data, build: { ...data.build, mereRoot: "/tmp/other" } },
        "1".repeat(64),
        materials,
      ),
    Error,
    "run root",
  );
});

Deno.test("no declaration records not-required without a fabricated smoke pass", () => {
  const result = lifecycleStatement(fixture(false), "1".repeat(64));
  assertEquals(result.predicate.smoke, { status: "not-required" });
  assertEquals(result.predicate.build, "passed");
});
