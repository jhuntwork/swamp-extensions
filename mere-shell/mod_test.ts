import {
  assertEquals,
  assertFalse,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import {
  ensureRoot,
  isUnreachablePath,
  model,
  parseSHA256SUMS,
  profileKdl,
  requireReachableWorkdir,
  resolveMereRoot,
  runCommand,
  sha256Hex,
  truncate,
  writeProfileKdl,
} from "./mod.ts";

Deno.test("package names reject profile syntax injection", () => {
  assertThrows(
    () =>
      model.methods.run.arguments.parse({
        packages: ['safe-package"\n profile {'],
        argv: ["mere", "describe"],
      }),
    Error,
    "package names",
  );
});

Deno.test("resolveMereRoot selects the host root without a symlink", () => {
  assertEquals(resolveMereRoot("", true), "/");
  assertEquals(resolveMereRoot("/", true), "/");
  assertEquals(resolveMereRoot("/tmp/mere-root", false), "/tmp/mere-root");
  assertEquals(
    resolveMereRoot("", false, "/repo/.swamp/mere-shell/root"),
    "/repo/.swamp/mere-shell/root",
  );
  assertEquals(
    resolveMereRoot("/tmp/mere-root", false, "/repo/default"),
    "/tmp/mere-root",
  );
  assertThrows(
    () => resolveMereRoot("/tmp/mere-root", true),
    Error,
    "requires mereRoot to be empty or '/'",
  );
});

Deno.test({
  name: "ensureRoot repairs a legacy host-store symlink",
  permissions: { read: true, write: true, run: true },
  async fn() {
    const root = await Deno.makeTempDir({ prefix: "mere-shell-test-" });
    try {
      await Deno.mkdir(`${root}/mere/keys`, { recursive: true });
      await Deno.writeTextFile(`${root}/mere/config.kdl`, "config {}\n");
      await Deno.writeTextFile(`${root}/mere/keys/mere.pub`, "test-key\n");
      await Deno.symlink("/mere/store", `${root}/mere/store`);

      const fakeMere = `${root}/fake-mere.sh`;
      await Deno.writeTextFile(
        fakeMere,
        '#!/bin/sh\nmkdir -p "$2/mere/store"\n',
      );
      await Deno.chmod(fakeMere, 0o755);

      await ensureRoot(root, fakeMere);

      const store = await Deno.lstat(`${root}/mere/store`);
      assertFalse(store.isSymlink);
      assertEquals(store.isDirectory, true);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});
Deno.test("parseSHA256SUMS finds an architecture-specific digest", () => {
  const sums = `${"a".repeat(64)}  mere-0.18.2-linux-x86_64\n${
    "b".repeat(64)
  } *mere-0.18.2-linux-aarch64\n`;
  assertEquals(
    parseSHA256SUMS(sums, "mere-0.18.2-linux-aarch64"),
    "b".repeat(64),
  );
});

Deno.test("parseSHA256SUMS rejects a missing binary", () => {
  assertThrows(
    () => parseSHA256SUMS(`${"a".repeat(64)}  other\n`, "missing"),
    Error,
    "does not contain",
  );
});

Deno.test("sha256Hex produces the canonical digest", async () => {
  assertEquals(
    await sha256Hex(new TextEncoder().encode("abc")),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
});

Deno.test("truncate keeps the start and the end of capped output", () => {
  assertEquals(truncate("abc", 3), { text: "abc", truncated: false });
  assertEquals(truncate("abcdefgh", 4), {
    text: "ab\n... [4 bytes truncated] ...\ngh",
    truncated: true,
  });
});

Deno.test("a pinned package is written with an exact version", () => {
  assertEquals(
    profileKdl(["busybox", { name: "zig", version: "0.17.1" }]),
    'profile {\n  package "busybox"\n  package "zig" version="0.17.1"\n}\n',
  );
});

Deno.test("package versions reject profile syntax injection", () => {
  for (const version of ['0.17.1" release=1', "0.17 1", ""]) {
    assertThrows(
      () =>
        model.methods.run.arguments.parse({
          packages: [{ name: "zig", version }],
          argv: ["zig", "version"],
        }),
      Error,
    );
  }
  assertThrows(
    () =>
      model.methods.run.arguments.parse({
        packages: [{ name: "zig", version: "0.17.1", release: 2 }],
        argv: ["zig", "version"],
      }),
    Error,
  );
});

Deno.test({
  name: "runCommand aborts a controlled child process",
  permissions: { run: true },
  async fn() {
    const controller = new AbortController();
    const pending = runCommand(Deno.execPath(), {
      args: [
        "eval",
        "await new Promise((resolve) => setTimeout(resolve, 10_000))",
      ],
      stdout: "piped",
      stderr: "piped",
    }, controller.signal);
    setTimeout(() => controller.abort(), 25);
    const output = await pending;
    assertEquals(output.success, false);
  },
});

Deno.test("only locations missing inside the namespace are unreachable", () => {
  for (
    const path of ["/tmp/work", "/tmp/a/b", "/mnt", "/mnt/x", "/sys/x", "/boot"]
  ) {
    assertEquals(isUnreachablePath(path), true, path);
  }
  for (
    const path of [
      "/",
      "/tmp",
      "/usr",
      "/usr/share",
      "/etc",
      "/bin",
      "/home/u/work",
      "/var/tmp",
      "/run",
      "/tmpfoo",
      "/mntx",
    ]
  ) {
    assertEquals(isUnreachablePath(path), false, path);
  }
});

Deno.test("system directories the smoke steps use are accepted", async () => {
  for (const path of ["/", "/usr", "/etc"]) {
    await requireReachableWorkdir(path);
  }
});

Deno.test("an unreachable working directory is refused with the reason", async () => {
  const dir = await Deno.makeTempDir({ dir: "/tmp", prefix: "workdir-" });
  try {
    await assertRejects(
      () => requireReachableWorkdir(dir),
      Error,
      "private tmpfs",
    );
  } finally {
    await Deno.remove(dir);
  }
});

Deno.test("a missing, relative, or non-directory working directory is refused", async () => {
  await assertRejects(
    () => requireReachableWorkdir("relative/path"),
    Error,
    "absolute",
  );
  await assertRejects(
    () => requireReachableWorkdir("/home/does-not-exist-xyz"),
    Error,
    "not usable",
  );
  const home = Deno.env.get("HOME") ?? "";
  const file = await Deno.makeTempFile({ dir: home, prefix: ".workdir-file-" });
  try {
    await assertRejects(
      () => requireReachableWorkdir(file),
      Error,
      "not a directory",
    );
  } finally {
    await Deno.remove(file);
  }
});

Deno.test("a symlink into /tmp is judged by where it points", async () => {
  const home = Deno.env.get("HOME") ?? "";
  const target = await Deno.makeTempDir({ dir: "/tmp", prefix: "workdir-" });
  const link = `${home}/.workdir-link-${crypto.randomUUID()}`;
  await Deno.symlink(target, link);
  try {
    await assertRejects(
      () => requireReachableWorkdir(link),
      Error,
      "private tmpfs",
    );
  } finally {
    await Deno.remove(link);
    await Deno.remove(target);
  }
});

Deno.test("a directory under the home is accepted", async () => {
  const home = Deno.env.get("HOME") ?? "";
  const dir = await Deno.makeTempDir({ dir: home, prefix: ".workdir-ok-" });
  try {
    await requireReachableWorkdir(dir);
  } finally {
    await Deno.remove(dir);
  }
});

Deno.test("concurrent runs with different packages write separate profiles", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const lists = [["zig"], [{ name: "zig", version: "0.17.1" }], ["make"]];
    const paths = await Promise.all(
      [...lists, ...lists].map((packages) => writeProfileKdl(dir, packages)),
    );
    assertEquals(new Set(paths).size, 3);
    for (const [i, packages] of lists.entries()) {
      assertEquals(paths[i], paths[i + 3]);
      assertEquals(await Deno.readTextFile(paths[i]), profileKdl(packages));
    }
    const left = [];
    for await (const entry of Deno.readDir(dir)) left.push(entry.name);
    assertEquals(left.filter((name) => name.endsWith(".tmp")), []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
