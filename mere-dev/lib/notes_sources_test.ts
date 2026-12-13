import { assertEquals, assertRejects } from "./assert_test.ts";
import { archiveNotes, githubReleaseNotes } from "./notes_sources.ts";
import { idsFromNotes } from "./release_notes.ts";
import { join } from "node:path";

const signal = new AbortController().signal;

Deno.test("GitHub release bodies in range become per-version notes", async () => {
  const releases = [
    { tag_name: "v2.54.0", body: "Fixes CVE-2026-1005." },
    { tag_name: "v2.53.1", body: "Fixes CVE-2026-1004." },
    { tag_name: "v2.53.1-rc1", body: "Fixes CVE-2026-1006.", prerelease: true },
    { tag_name: "v2.53.0", body: "Fixes CVE-2026-1003." },
    { tag_name: "v2.53.2", body: "draft", draft: true },
    { tag_name: "v2.53.3", body: null },
  ];
  const { files, note } = await githubReleaseNotes(
    { owner: "o", repo: "r" },
    "2.53.0",
    "2.53.1",
    ["v", ""],
    { fetcher: () => Promise.resolve(Response.json(releases)), signal },
  );
  // The release in range, and the current one for what it already announced.
  assertEquals(files.map((f) => f.path), [
    "releases/2.53.1",
    "releases/2.53.0",
  ]);
  assertEquals(note, "1 release in range");
  assertEquals(idsFromNotes(files, "2.53.0", "2.53.1").ids.map((i) => i.id), [
    "CVE-2026-1004",
  ]);
});

Deno.test("a GitHub failure is an error the caller can record", async () => {
  await assertRejects(
    () =>
      githubReleaseNotes({ owner: "o", repo: "r" }, "1", "2", [""], {
        fetcher: () => Promise.resolve(new Response("no", { status: 404 })),
        signal,
      }),
    Error,
    "HTTP 404",
  );
});

async function makeArchive(
  build: (root: string) => Promise<void>,
  name: string,
): Promise<{ archive: string; clean: () => Promise<void> }> {
  const dir = await Deno.makeTempDir({ prefix: "notes-archive-" });
  await Deno.mkdir(join(dir, "src", name), { recursive: true });
  await build(join(dir, "src", name));
  const archive = join(dir, `${name}.tar.gz`);
  const result = await new Deno.Command("tar", {
    args: ["-czf", archive, "-C", join(dir, "src"), name],
  }).output();
  if (!result.success) throw new Error("tar failed");
  return { archive, clean: () => Deno.remove(dir, { recursive: true }) };
}

Deno.test("archiveNotes reads in-range notes files and ignores everything else", async () => {
  const { archive, clean } = await makeArchive(async (root) => {
    await Deno.mkdir(join(root, "Documentation", "RelNotes"), {
      recursive: true,
    });
    await Deno.writeTextFile(
      join(root, "Documentation", "RelNotes", "1.1.0.adoc"),
      "Fixes CVE-2026-2001.\n",
    );
    await Deno.writeTextFile(
      join(root, "Documentation", "RelNotes", "1.0.0.adoc"),
      "Fixes CVE-2026-2000.\n",
    );
    await Deno.writeTextFile(
      join(root, "NEWS"),
      "Version 1.1.0\n\nFixes CVE-2026-2002.\n\nVersion 1.0.0\n\nold\n",
    );
    await Deno.writeTextFile(join(root, "README"), "Fixes CVE-2026-2003.\n");
  }, "proj-1.1.0");
  try {
    const { files, note } = await archiveNotes(
      archive,
      "1.0.0",
      "1.1.0",
      signal,
    );
    assertEquals(files.map((f) => f.path).sort(), [
      "Documentation/RelNotes/1.0.0.adoc",
      "Documentation/RelNotes/1.1.0.adoc",
      "NEWS",
    ]);
    assertEquals(note, "read 3 notes files");
    assertEquals(idsFromNotes(files, "1.0.0", "1.1.0").ids.map((i) => i.id), [
      "CVE-2026-2001",
      "CVE-2026-2002",
    ]);
  } finally {
    await clean();
  }
});

Deno.test("a notes file that is a symlink is never read", async () => {
  const secret = await Deno.makeTempFile({ prefix: "notes-secret-" });
  await Deno.writeTextFile(secret, "Fixes CVE-2026-9000 from the host.\n");
  const { archive, clean } = await makeArchive(async (root) => {
    await Deno.symlink(secret, join(root, "NEWS"));
    await Deno.writeTextFile(
      join(root, "CHANGES"),
      "Version 2\n\nFixes CVE-2026-2100.\n\nVersion 1\n\nold\n",
    );
  }, "link-2");
  try {
    const { files } = await archiveNotes(archive, "1", "2", signal);
    assertEquals(files.map((f) => f.path), ["CHANGES"]);
    assertEquals(files.some((f) => f.text.includes("CVE-2026-9000")), false);
  } finally {
    await clean();
    await Deno.remove(secret);
  }
});

Deno.test("archiveNotes explains an archive it cannot use", async () => {
  assertEquals(
    (await archiveNotes("/tmp/source.zip", "1", "2", signal)).note,
    "source is not a tar archive",
  );
  const { archive, clean } = await makeArchive(async (root) => {
    await Deno.writeTextFile(join(root, "README"), "nothing\n");
  }, "plain-2");
  try {
    assertEquals(
      (await archiveNotes(archive, "1", "2", signal)).note,
      "no notes files found",
    );
  } finally {
    await clean();
  }
});
