import { assertEquals } from "jsr:@std/assert@1.0.19";
import { join } from "node:path";

const ROOT = new URL("../", import.meta.url).pathname;

/** Where the recipe lives in a delivery's worktree; a change to it is a recipe change. */
const RECIPE = "recipes/x/recipe.kdl";

async function swamp(dir: string, args: string[]) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(Deno.env.toObject())) {
    if (key.startsWith("SWAMP_") && key !== "SWAMP_HOME") continue;
    env[key] = value;
  }
  const out = await new Deno.Command("swamp", {
    args,
    cwd: dir,
    env,
    clearEnv: true,
    stdin: "null",
  }).output();
  return {
    code: out.code,
    stdout: new TextDecoder().decode(out.stdout),
    stderr: new TextDecoder().decode(out.stderr),
  };
}

async function json(dir: string, args: string[]) {
  const result = await swamp(dir, [...args, "--json"]);
  for (const text of [result.stdout, result.stderr]) {
    const clean = text.split("\n").filter((l) => !l.startsWith('{"event"'))
      .join("\n").trim();
    if (!clean) continue;
    try {
      return JSON.parse(clean);
    } catch { /* try the next stream */ }
  }
  throw new Error(
    `not JSON (exit ${result.code}): ${result.stdout}${result.stderr}`,
  );
}

Deno.test("deliver-change refuses a message that breaks the profile before it commits anything", async () => {
  const dir = await Deno.makeTempDir({ prefix: "mere-delivery-it-" });
  try {
    assertEquals((await swamp(dir, ["init", "--tool", "none"])).code, 0);
    for (const extension of ["mere-delivery", "github-pr"]) {
      const add = await swamp(dir, [
        "extension",
        "source",
        "add",
        join(ROOT, extension),
      ]);
      assertEquals(add.code, 0, add.stderr);
    }
    const created = await swamp(dir, [
      "behavior",
      "create",
      "@jeremy/github-pr",
      "mere-pr",
      "--global-arg",
      "repository=jhuntwork/mere",
      "--global-arg",
      "baseBranch=main",
      "--global-arg",
      "expectedActor=nobody",
      "--global-arg",
      "authMode=gh",
    ]);
    assertEquals(created.code, 0, created.stderr);

    // A message that breaks the standard is refused when the text is composed,
    // before any work. A branch name is only known to the later check.
    const cases: Array<[string, string, string, string]> = [
      [
        "merelinux",
        "Upgrade jq to 1.8.2\n\nAll tests pass.",
        "bump-jq",
        "compose-text",
      ],
      [
        "mere",
        "Fix a leak\n\nThe buffer was not freed. All tests pass.",
        "fix-a-leak",
        "compose-text",
      ],
      [
        "mere",
        "Fix a leak\n\nCo-authored-by: A <a@example.org>",
        "fix-a-leak",
        "compose-text",
      ],
      [
        "mere",
        "Fix a leak\n\nI could not reproduce the crash with my test.",
        "fix-a-leak",
        "compose-text",
      ],
      ["mere", "Fix a leak", "Bad/Branch", "check-message"],
    ];
    for (const [profile, message, branch, refusedBy] of cases) {
      const separator = message.indexOf("\n\n");
      const subject = separator < 0 ? message : message.slice(0, separator);
      const rationale = separator < 0 ? "" : message.slice(separator + 2);
      const run = await deliver(dir, "/nonexistent", "a".repeat(40), {
        subject,
        rationale,
        profile,
        branch,
        repository: "jhuntwork/mere",
        prBinding: "mere-pr",
      });
      assertEquals(run.status, "failed", message);
      const steps = (run.jobs as {
        steps: { name: string; status: string; error?: string }[];
      }[]).flatMap((j) => j.steps);
      const find = (name: string) => steps.find((s) => s.name === name);
      assertEquals(find(refusedBy)?.status, "failed", message);
      assertEquals(find("commit")?.status, "skipped", message);
      assertEquals(find("push")?.status, "skipped", message);
      assertEquals(
        String(find(refusedBy)?.error).includes("commit standards"),
        true,
        message,
      );
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** A bare remote and a worktree with `main` pushed and a bump branch checked out. */
async function fixture(dir: string, message: string, commitIt: boolean) {
  const sh = async (cwd: string, ...args: string[]) => {
    // swamp-quality-ignore deno-command: test fixture repository, fixed argv
    const out = await new Deno.Command("git", {
      args: ["-c", "user.name=t", "-c", "user.email=t@example.org", ...args],
      cwd,
      stdout: "piped",
      stderr: "piped",
    }).output();
    if (out.code !== 0) throw new Error(new TextDecoder().decode(out.stderr));
    return new TextDecoder().decode(out.stdout).trim();
  };
  const remote = join(dir, "remote.git");
  const work = join(dir, "work");
  await Deno.mkdir(remote);
  await sh(remote, "init", "-q", "--bare");
  await Deno.mkdir(join(work, "recipes", "x"), { recursive: true });
  await sh(work, "init", "-q", "-b", "main");
  await Deno.writeTextFile(join(work, RECIPE), "version 1\n");
  await sh(work, "add", ".");
  await sh(work, "commit", "-q", "-m", "base");
  await sh(work, "remote", "add", "origin", remote);
  await sh(work, "push", "-q", "origin", "main");
  const base = await sh(work, "rev-parse", "HEAD");
  await sh(work, "checkout", "-q", "-b", "bump-x-2");
  await Deno.writeTextFile(join(work, RECIPE), "version 2\n");
  if (commitIt) {
    await sh(work, "add", RECIPE);
    await sh(work, "commit", "-q", "-m", message);
  }
  return { remote, work, base, sh };
}

interface DeliveryInputs {
  subject: string;
  rationale?: string;
  profile?: string;
  branch?: string;
  checkDetail?: string;
  issue?: number;
  issueAction?: string;
  repository?: string;
  prBinding?: string;
}

async function deliver(
  dir: string,
  work: string,
  base: string,
  input: DeliveryInputs,
) {
  return await json(dir, [
    "workflow",
    "run",
    "@jeremy/mere-delivery/deliver-change",
    "--input",
    `worktreePath=${work}`,
    "--input",
    `branch=${input.branch ?? "bump-x-2"}`,
    "--input",
    `baseSha=${base}`,
    "--input",
    `allowedPaths:json=${JSON.stringify([RECIPE])}`,
    "--input",
    `title=${input.subject}`,
    "--input",
    `rationale=${input.rationale ?? ""}`,
    "--input",
    `profile=${input.profile ?? "merelinux"}`,
    "--input",
    `repository=${input.repository ?? "jhuntwork/merelinux"}`,
    "--input",
    `prBinding=${input.prBinding ?? "pr"}`,
    "--input",
    "checkName=validation",
    "--input",
    `checkDetail=${input.checkDetail ?? "Covered."}`,
    "--input",
    `issue=${input.issue ?? 0}`,
    "--input",
    `issueAction=${input.issueAction ?? "reference"}`,
  ]);
}

async function repoWithExtensions(dir: string) {
  assertEquals((await swamp(dir, ["init", "--tool", "none"])).code, 0);
  for (const extension of ["mere-delivery", "github-pr"]) {
    const add = await swamp(dir, [
      "extension",
      "source",
      "add",
      join(ROOT, extension),
    ]);
    assertEquals(add.code, 0, add.stderr);
  }
  const created = await swamp(dir, [
    "behavior",
    "create",
    "@jeremy/github-pr",
    "pr",
    "--global-arg",
    "repository=jhuntwork/merelinux",
    "--global-arg",
    "baseBranch=main",
    "--global-arg",
    "expectedActor=nobody",
    "--global-arg",
    "authMode=gh",
  ]);
  assertEquals(created.code, 0, created.stderr);
}

type Step = {
  name: string;
  status: string;
  error?: string;
  outputs?: Record<string, unknown>;
};
const stepsOf = (run: { jobs: { steps: Step[] }[] }) =>
  run.jobs.flatMap((j) => j.steps);

Deno.test("the workflow refuses validation evidence copied into the rationale", async () => {
  const dir = await Deno.makeTempDir({ prefix: "mere-delivery-it-" });
  try {
    await repoWithExtensions(dir);
    const subject = "Add a package";
    const checkDetail = "The build passed.";
    const rationale =
      `The package adds the runtime dependency.\n\n${checkDetail}`;
    const { remote, work, base, sh } = await fixture(
      dir,
      `${subject}\n\n${rationale}`,
      false,
    );
    const run = await deliver(dir, work, base, {
      subject,
      rationale,
      checkDetail,
    });
    const find = (name: string) =>
      stepsOf(run).find((step) => step.name === name);
    assertEquals(find("compose-text")?.status, "succeeded");
    assertEquals(find("prepare-body")?.status, "succeeded");
    assertEquals(find("assert-text-contract")?.status, "failed");
    assertEquals(find("commit")?.status, "skipped");
    assertEquals(find("push")?.status, "skipped");
    assertEquals(await sh(work, "rev-parse", "HEAD"), base);
    assertEquals(await sh(remote, "branch", "--list", "bump-x-2"), "");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the delivery composes commit and PR text from title and rationale", async () => {
  const dir = await Deno.makeTempDir({ prefix: "mere-delivery-it-" });
  try {
    await repoWithExtensions(dir);
    const subject = "Add a package";
    const rationale = "No host installation or kernel changes.";
    const checkDetail = "Build and smoke tests passed in the isolated profile.";
    const { remote, work, base, sh } = await fixture(
      dir,
      `${subject}\n\n${rationale}`,
      false,
    );
    const run = await deliver(dir, work, base, {
      subject,
      rationale,
      checkDetail,
    });
    const find = (name: string) =>
      stepsOf(run).find((step) => step.name === name);
    assertEquals(find("compose-text")?.status, "succeeded");
    assertEquals(find("prepare-body")?.status, "succeeded");
    assertEquals(find("assert-text-contract")?.status, "succeeded");
    assertEquals(find("check-description")?.status, "succeeded");
    assertEquals(find("commit")?.status, "succeeded");
    assertEquals(find("push")?.status, "succeeded");
    assertEquals(
      find("compose-text")?.outputs?.commitMessage,
      `${subject}\n\n${rationale}`,
    );
    assertEquals(find("prepare-body")?.outputs?.body, rationale);
    assertEquals(
      String(find("compose-text")?.outputs?.commitMessage).includes(
        checkDetail,
      ),
      false,
    );
    assertEquals(
      String(find("prepare-body")?.outputs?.body).includes(checkDetail),
      false,
    );
    assertEquals(await sh(remote, "branch", "--list", "bump-x-2") !== "", true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a fixes issue action uses the closing reference from the commit body", async () => {
  const dir = await Deno.makeTempDir({ prefix: "mere-delivery-it-" });
  try {
    await repoWithExtensions(dir);
    const subject = "Add a package";
    const rationale = "Fixes #42";
    const message = subject + String.fromCharCode(10, 10) + rationale;
    const { remote, work, base, sh } = await fixture(dir, message, false);
    const run = await deliver(dir, work, base, {
      subject,
      rationale,
      issue: 42,
      issueAction: "fixes",
    });
    const find = (name: string) =>
      stepsOf(run).find((step) => step.name === name);
    assertEquals(run.status, "failed");
    assertEquals(find("prepare-body")?.status, "succeeded");
    assertEquals(find("check-message")?.status, "succeeded");
    assertEquals(find("verify-commit")?.status, "succeeded");
    assertEquals(find("push")?.status, "succeeded");
    assertEquals(await sh(remote, "rev-parse", "bump-x-2") !== base, true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
Deno.test("a branch that already has its commit is not committed twice, and a diff outside the allowed paths is never pushed", async () => {
  const dir = await Deno.makeTempDir({ prefix: "mere-delivery-it-" });
  try {
    await repoWithExtensions(dir);
    const { remote, work, base, sh } = await fixture(
      dir,
      "x: upgrade to 2",
      true,
    );
    const before = await sh(work, "rev-parse", "HEAD");
    const run = await deliver(dir, work, base, { subject: "x: upgrade to 2" });
    const steps = stepsOf(run);
    const find = (n: string) => steps.find((s) => s.name === n);
    assertEquals(find("status")?.status, "succeeded");
    assertEquals(find("commit")?.status, "skipped");
    assertEquals(find("head")?.status, "succeeded");
    assertEquals(find("verify-commit")?.status, "succeeded");
    assertEquals(find("assert-scoped")?.status, "succeeded");
    assertEquals(find("push")?.status, "succeeded");
    assertEquals(await sh(work, "rev-parse", "HEAD"), before);
    assertEquals(await sh(remote, "rev-parse", "bump-x-2"), before);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a first run commits the allowed paths, then pushes the commit it made", async () => {
  const dir = await Deno.makeTempDir({ prefix: "mere-delivery-it-" });
  try {
    await repoWithExtensions(dir);
    const { remote, work, base, sh } = await fixture(
      dir,
      "x: upgrade to 2",
      false,
    );
    await deliver(dir, work, base, { subject: "x: upgrade to 2" });
    const head = await sh(work, "rev-parse", "HEAD");
    assertEquals(head === base, false);
    assertEquals(await sh(work, "log", "-1", "--format=%s"), "x: upgrade to 2");
    assertEquals(await sh(remote, "rev-parse", "bump-x-2"), head);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a path outside the allowed list stops the run before the push", async () => {
  const dir = await Deno.makeTempDir({ prefix: "mere-delivery-it-" });
  try {
    await repoWithExtensions(dir);
    const { remote, work, base, sh } = await fixture(
      dir,
      "x: upgrade to 2",
      true,
    );
    await Deno.writeTextFile(join(work, "other.kdl"), "x\n");
    await sh(work, "add", "other.kdl");
    await sh(work, "commit", "-q", "-m", "x: upgrade to 2");
    const run = await deliver(dir, work, base, { subject: "x: upgrade to 2" });
    const find = (n: string) => stepsOf(run).find((s) => s.name === n);
    assertEquals(find("assert-scoped")?.status, "failed");
    assertEquals(find("push")?.status, "skipped");
    assertEquals(await sh(remote, "branch", "--list", "bump-x-2"), "");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a branch with no change at all stops before the push instead of publishing an empty branch", async () => {
  const dir = await Deno.makeTempDir({ prefix: "mere-delivery-it-" });
  try {
    await repoWithExtensions(dir);
    const { remote, work, base, sh } = await fixture(dir, "x", false);
    // Undo the edit the fixture made: a clean tree sitting on the base commit.
    await sh(work, "checkout", "--", RECIPE);
    const run = await deliver(dir, work, base, { subject: "x: upgrade to 2" });
    const find = (n: string) => stepsOf(run).find((s) => s.name === n);
    assertEquals(run.status, "failed");
    assertEquals(find("status")?.status, "succeeded");
    assertEquals(find("commit")?.status, "skipped");
    // The tip is still the base commit, so the read-back check refuses its
    // subject before the diff is looked at.
    assertEquals(find("verify-commit")?.status, "failed");
    assertEquals(find("push")?.status, "skipped");
    assertEquals(await sh(remote, "branch", "--list", "bump-x-2"), "");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
