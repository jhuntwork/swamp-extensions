import { assertEquals } from "../lib/assert_test.ts";
import { createRepo } from "./harness.ts";
import { join } from "node:path";

Deno.test("the lifecycle workflows validate on the real engine", async () => {
  const repo = await createRepo();
  try {
    for (const name of ["recipe-gc", "recipe-rebuild"]) {
      const result = await repo.json([
        "workflow",
        "validate",
        `@jeremy/mere-dev/${name}`,
      ]);
      assertEquals(result.passed, true, name);
    }
  } finally {
    await repo.cleanup();
  }
});

Deno.test("recipe-gc reports old build state on the real engine and removes it only when told to", async () => {
  const repo = await createRepo();
  const root = await Deno.makeTempDir({ prefix: "mere-it-root-" });
  try {
    const stale = join(root, "mere", "dev", "build", "demo-1.0-1-0123456789ab");
    await Deno.mkdir(stale, { recursive: true });
    await Deno.writeTextFile(join(stale, "build.log"), "x".repeat(4096));
    const old = new Date(Date.now() - 30 * 86_400_000);
    await Deno.utime(stale, old, old);
    for (
      const args of [
        [
          "behavior",
          "create",
          "@jeremy/mere-dev/recipes",
          "merelinux",
          "--global-arg",
          "ensureCheckout=false",
        ],
        [
          "behavior",
          "create",
          "@jeremy/mere-dev",
          "merelinux-recipe-validation",
          "--global-arg",
          `mereRoot=${root}`,
        ],
      ]
    ) {
      const created = await repo.json(args);
      assertEquals(created.name !== undefined, true);
    }
    const gc = async (apply: boolean) => {
      const run = await repo.json([
        "workflow",
        "run",
        "@jeremy/mere-dev/recipe-gc",
        "--input",
        `apply=${apply}`,
      ]);
      assertEquals(run.status, "succeeded");
      const found = await repo.json([
        "data",
        "query",
        'modelName == "merelinux-recipe-validation" && name == "gc-result"',
        "--select",
        "content",
      ]);
      return (found.results as Record<string, unknown>[])[0];
    };
    const report = await gc(false);
    assertEquals(report.apply, false);
    assertEquals(
      (report.items as { path: string }[]).map((i) => i.path),
      [stale],
    );
    await Deno.stat(stale);
    const applied = await gc(true);
    assertEquals(
      (applied.items as { removed: boolean }[]).map((i) => i.removed),
      [true],
    );
    let gone = false;
    try {
      await Deno.stat(stale);
    } catch (error) {
      gone = error instanceof Deno.errors.NotFound;
    }
    assertEquals(gone, true);
  } finally {
    await repo.cleanup();
    await Deno.remove(root, { recursive: true });
  }
});
