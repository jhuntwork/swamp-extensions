import { join } from "node:path";
import { assertEquals, assertRejects } from "./assert_test.ts";
import {
  assertOutputArchives,
  childDirectories,
  discardTree,
  escapeRegExp,
  repositoryDir,
  runRepositoryName,
  staleChildren,
  treeBytes,
} from "./discard.ts";

const DAY = 24 * 60 * 60 * 1000;

async function age(path: string, days: number, now = Date.now()) {
  const when = new Date(now - days * DAY);
  await Deno.utime(path, when, when);
}

Deno.test("a run repository is named from the first groups of the run id", () => {
  assertEquals(
    runRepositoryName("292642F0-7ff3-48ba-9761-d1e5b87b4252"),
    "run-292642f0-7ff3",
  );
  assertEquals(
    repositoryDir("/root", "run-292642f0-7ff3"),
    "/root/mere/dev/repo/run-292642f0-7ff3",
  );
  for (const bad of ["", "local", "../x", "run-1"]) {
    assertEquals(
      (() => {
        try {
          runRepositoryName(bad);
          return "accepted";
        } catch (error) {
          return (error as Error).message;
        }
      })(),
      "runId must be a workflow run id",
    );
  }
});

Deno.test("discardTree removes a read-only tree, ignores a missing one, and never follows a link", async () => {
  const base = await Deno.makeTempDir({ prefix: "discard-" });
  try {
    const outside = join(base, "outside");
    await Deno.mkdir(outside);
    await Deno.writeTextFile(join(outside, "keep"), "kept");
    const tree = join(base, "tree");
    await Deno.mkdir(join(tree, "a", "b"), { recursive: true });
    await Deno.writeTextFile(join(tree, "a", "b", "file"), "x");
    await Deno.symlink(outside, join(tree, "a", "link"));
    await Deno.chmod(join(tree, "a", "b"), 0o500);
    await Deno.chmod(join(tree, "a"), 0o500);
    await discardTree(tree);
    await assertRejects(
      () => Deno.stat(tree),
      Deno.errors.NotFound,
      "",
    );
    assertEquals(await Deno.readTextFile(join(outside, "keep")), "kept");
    await discardTree(join(base, "missing"));
    await Deno.writeTextFile(join(base, "plain"), "x");
    await assertRejects(
      () => discardTree(join(base, "plain")),
      Error,
      "non-directory",
    );
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("staleChildren lists only matching directories older than the limit", async () => {
  const base = await Deno.makeTempDir({ prefix: "stale-" });
  try {
    for (
      const [name, days] of [["run-old", 10], ["run-new", 1], ["other", 30]]
    ) {
      await Deno.mkdir(join(base, name as string));
      await age(join(base, name as string), days as number);
    }
    await Deno.writeTextFile(join(base, "run-file"), "x");
    await age(join(base, "run-file"), 40);
    await Deno.symlink(join(base, "run-old"), join(base, "run-link"));
    const found = await staleChildren(base, /^run-/, 7);
    assertEquals(found.map((entry) => entry.path), [join(base, "run-old")]);
    assertEquals(found[0].ageDays, 10);
    assertEquals(
      (await childDirectories(base, /^run-/)).map((entry) => entry.path),
      [join(base, "run-new"), join(base, "run-old")],
    );
    assertEquals(await staleChildren(join(base, "missing"), /./, 1), []);
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("assertOutputArchives accepts only package files in an export directory", async () => {
  const root = await Deno.makeTempDir({ prefix: "outputs-" });
  try {
    const exported = join(root, "mere", "dev", "outputs", "demo-1.0-1-x86_64");
    await Deno.mkdir(exported, { recursive: true });
    const good = join(exported, "demo-1.0-1-x86_64-aa.pkg.tar.zst");
    await Deno.writeTextFile(good, "x");
    await assertOutputArchives(root, [good]);
    await assertOutputArchives(root, []);
    const link = join(exported, "link.pkg.tar.zst");
    await Deno.symlink(good, link);
    for (
      const bad of [
        `${exported}/../demo-1.0-1-x86_64/demo-1.0-1-x86_64-aa.pkg.tar.zst`,
        join(root, "mere", "dev", "outputs", "stray.pkg.tar.zst"),
        join(exported, "notes.txt"),
        "/etc/passwd",
        link,
      ]
    ) {
      await assertRejects(
        () => assertOutputArchives(root, [bad]),
        Error,
        bad,
      );
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("treeBytes measures a tree and escapeRegExp makes text literal", async () => {
  const base = await Deno.makeTempDir({ prefix: "size-" });
  try {
    await Deno.writeFile(join(base, "blob"), new Uint8Array(256 * 1024));
    assertEquals((await treeBytes(base)) >= 256 * 1024, true);
  } finally {
    await Deno.remove(base, { recursive: true });
  }
  assertEquals(new RegExp(`^${escapeRegExp("a.b+c")}$`).test("a.b+c"), true);
  assertEquals(new RegExp(`^${escapeRegExp("a.b")}$`).test("axb"), false);
});
