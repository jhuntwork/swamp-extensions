import {
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { extension, lifecycleStatement } from "./lifecycle_evidence.ts";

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
  // A package whose name extends another's, as pcre2-dev extends pcre2.
  const devName = `htop-dev-3.5.3-1-x86_64-${"9".repeat(64)}.pkg.tar.zst`;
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
      buildCacheDir: "/tmp/cache",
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
        {
          fileName: devName,
          path: `${root}/mere/dev/outputs/htop/${devName}`,
          sha256: "8".repeat(64),
        },
      ],
    },
    smoke: hasSmoke
      ? {
        ok: true as const,
        resultsPath: "/tmp/results",
        packages: [
          { package: "htop-dev", archiveSha256: "8".repeat(64) },
          { package: "htop", archiveSha256: "d".repeat(64) },
        ],
      }
      : null,
  };
}

Deno.test("lifecycle evidence binds installed smoke to every build output and refuses mismatches", () => {
  const data = fixture(true);
  const materials = {
    runnerSha256: "e".repeat(64),
    dependencyManifestSha256: "f".repeat(64),
  };
  const result = lifecycleStatement(data, "1".repeat(64), materials);
  assertEquals(result.predicate.smoke, {
    status: "passed",
    runner: "recipe-smoke",
    packages: [
      {
        package: "htop",
        archive: data.build.outputs[0].fileName,
        archiveSha256: "d".repeat(64),
      },
      {
        package: "htop-dev",
        archive: data.build.outputs[1].fileName,
        archiveSha256: "8".repeat(64),
      },
    ],
    ...materials,
  });
  const [htop, dev] = data.smoke!.packages;
  for (
    const packages of [
      [htop],
      [dev],
      [htop, htop],
      [htop, dev, { package: "extra", archiveSha256: "7".repeat(64) }],
      [htop, { ...dev, archiveSha256: "0".repeat(64) }],
      [htop, { ...dev, archiveSha256: htop.archiveSha256 }],
    ]
  ) {
    assertThrows(
      () =>
        lifecycleStatement(
          { ...data, smoke: { ...data.smoke!, packages } },
          "1".repeat(64),
          materials,
        ),
      Error,
      "every recorded build output",
    );
  }
  assertThrows(
    () => lifecycleStatement({ ...data, smoke: null }, "1".repeat(64)),
    Error,
    "no passing evidence",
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

Deno.test("discardLifecycleRoot removes only the private root of a lifecycle run and keeps the signed files", async () => {
  const repo = await Deno.makeTempDir({ prefix: "lifecycle-discard-" });
  try {
    const parent = join(repo, ".swamp", "mere-dev", "lifecycle");
    const workspace = join(parent, "run-Ab12Cd");
    await Deno.mkdir(join(workspace, "root", "mere", "store", "locked"), {
      recursive: true,
    });
    await Deno.writeTextFile(join(workspace, "root", "mere", "blob"), "x");
    await Deno.chmod(join(workspace, "root", "mere", "store", "locked"), 0o500);
    await Deno.writeTextFile(join(workspace, "statement.json"), "{}");
    await Deno.writeTextFile(join(workspace, "bundle.json"), "{}");
    const written: { spec: string; data: Record<string, unknown> }[] = [];
    const ctx = {
      repoDir: repo,
      writeResource: (spec: string, _name: string, data: unknown) => {
        written.push({ spec, data: data as Record<string, unknown> });
        return Promise.resolve({ name: spec });
      },
    };
    const discard = extension.methods[0].discardLifecycleRoot;
    await discard.execute({ workspace }, ctx as never);
    await assertRejects(() => Deno.stat(join(workspace, "root")));
    assertEquals(
      await Deno.readTextFile(join(workspace, "statement.json")),
      "{}",
    );
    assertEquals(await Deno.readTextFile(join(workspace, "bundle.json")), "{}");
    assertEquals(written[0].spec, "lifecycleCleanup");
    // A second call is harmless.
    await discard.execute({ workspace }, ctx as never);
    for (
      const bad of [
        join(repo, "elsewhere"),
        join(parent, "run-Ab12Cd", "root"),
        join(parent, "keep-me"),
        join(parent, "..", "lifecycle-x", "run-A"),
        "/",
      ]
    ) {
      await assertRejects(
        () => discard.execute({ workspace: bad }, ctx as never),
        Error,
        "is not a lifecycle run workspace",
      );
    }
  } finally {
    await Deno.remove(repo, { recursive: true });
  }
});
