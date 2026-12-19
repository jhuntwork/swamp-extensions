import { join } from "node:path";
import { assertEquals, assertRejects } from "./assert_test.ts";
import { linkBuildCache, rootCachePath } from "./cache.ts";
import { discardTree } from "./discard.ts";

/** A root shaped like the one `mere store init` leaves: empty cache directories. */
async function freshRoot(base: string, name: string): Promise<string> {
  const root = join(base, name);
  await Deno.mkdir(join(rootCachePath(root), "build"), { recursive: true });
  await Deno.mkdir(join(rootCachePath(root), "sources"), { recursive: true });
  return root;
}

async function withTemp(run: (base: string) => Promise<void>) {
  const base = await Deno.makeTempDir({ prefix: "mere-cache-test-" });
  try {
    await run(base);
  } finally {
    await Deno.remove(base, { recursive: true });
  }
}

Deno.test("an empty root cache is replaced by a link to the shared cache", async () => {
  await withTemp(async (base) => {
    const shared = join(base, "shared");
    const root = await freshRoot(base, "run-a");
    await linkBuildCache(root, shared);
    assertEquals(await Deno.readLink(rootCachePath(root)), shared);
    for (const name of ["build", "sources"]) {
      assertEquals((await Deno.stat(join(shared, name))).isDirectory, true);
      // Reachable through the root's own path, which is what Mere uses.
      assertEquals(
        (await Deno.stat(join(rootCachePath(root), name))).isDirectory,
        true,
      );
    }
  });
});

Deno.test("a second root sees what the first wrote", async () => {
  await withTemp(async (base) => {
    const shared = join(base, "shared");
    const first = await freshRoot(base, "run-a");
    const second = await freshRoot(base, "run-b");
    await linkBuildCache(first, shared);
    await Deno.writeTextFile(
      join(rootCachePath(first), "build", "entry"),
      "artifact",
    );
    await linkBuildCache(second, shared);
    assertEquals(
      await Deno.readTextFile(join(rootCachePath(second), "build", "entry")),
      "artifact",
    );
  });
});

Deno.test("linking again to the same cache changes nothing", async () => {
  await withTemp(async (base) => {
    const shared = join(base, "shared");
    const root = await freshRoot(base, "run-a");
    await linkBuildCache(root, shared);
    await Deno.writeTextFile(join(shared, "build", "entry"), "artifact");
    await linkBuildCache(root, shared);
    await linkBuildCache(root, shared);
    assertEquals(
      await Deno.readTextFile(join(shared, "build", "entry")),
      "artifact",
    );
  });
});

Deno.test("a root without a cache directory gets the link", async () => {
  await withTemp(async (base) => {
    const shared = join(base, "shared");
    const root = join(base, "run-a");
    await Deno.mkdir(root);
    await linkBuildCache(root, shared);
    assertEquals(await Deno.readLink(rootCachePath(root)), shared);
  });
});

Deno.test("a root that already holds cache files is not replaced", async () => {
  await withTemp(async (base) => {
    const root = await freshRoot(base, "run-a");
    await Deno.writeTextFile(join(rootCachePath(root), "build", "entry"), "x");
    await assertRejects(
      () => linkBuildCache(root, join(base, "shared")),
      Error,
      "already holds build cache files",
    );
    assertEquals(
      await Deno.readTextFile(join(rootCachePath(root), "build", "entry")),
      "x",
    );
  });
});

Deno.test("a root linked to another cache is not repointed", async () => {
  await withTemp(async (base) => {
    const root = await freshRoot(base, "run-a");
    await linkBuildCache(root, join(base, "one"));
    await assertRejects(
      () => linkBuildCache(root, join(base, "two")),
      Error,
      "refusing to repoint",
    );
  });
});

Deno.test("the shared cache must be a normalized absolute path", async () => {
  await withTemp(async (base) => {
    const root = await freshRoot(base, "run-a");
    for (const bad of ["cache", "/a/../b", "/a//b", "/a/b/", "/"]) {
      await assertRejects(
        () => linkBuildCache(root, bad),
        Error,
        "normalized absolute path",
      );
    }
    assertEquals((await Deno.lstat(rootCachePath(root))).isSymlink, false);
  });
});

Deno.test("discarding a linked root leaves the shared cache intact", async () => {
  await withTemp(async (base) => {
    const shared = join(base, "shared");
    const root = await freshRoot(base, "run-a");
    await linkBuildCache(root, shared);
    await Deno.writeTextFile(join(shared, "build", "entry"), "artifact");
    await Deno.writeTextFile(join(root, "private"), "store");
    await discardTree(root);
    assertEquals(
      await Deno.readTextFile(join(shared, "build", "entry")),
      "artifact",
    );
    await assertRejects(
      () => Deno.lstat(root),
      Deno.errors.NotFound,
      "",
    );
  });
});
