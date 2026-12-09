// deno-lint-ignore-file no-import-prefix no-explicit-any
import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import {
  binaryDigests,
  compareVersions,
  lastUsedVersion,
  model,
} from "./mod.ts";

const A = "a".repeat(64);
const B = "b".repeat(64);
const SUMS =
  `${A}  mere-0.27.0-linux-x86_64\n${B}  mere-0.27.0-linux-aarch64\n${
    "c".repeat(64)
  }  mere-0.26.1-linux-x86_64\n`;

Deno.test("versions compare numerically", () => {
  assertEquals(compareVersions("0.27.0", "0.9.9"), 1);
  assertEquals(compareVersions("0.23.2", "0.27.0"), -1);
  assertEquals(compareVersions("1.0.0", "1.0.0"), 0);
});

Deno.test("binary digests are read for the requested version only", () => {
  assertEquals(binaryDigests(SUMS, "0.27.0"), { x86_64: A, aarch64: B });
  let threw = false;
  try {
    binaryDigests(SUMS, "0.30.0");
  } catch {
    threw = true;
  }
  assertEquals(threw, true);
});

Deno.test("last-used version is the newest valid mereVersion in a behavior's records", () => {
  assertEquals(
    lastUsedVersion([
      { attributes: { mereVersion: "0.23.2" } },
      { attributes: { mereVersion: "0.27.0" } },
      { attributes: { mereVersion: "latest" } },
      { attributes: {} },
    ]),
    "0.27.0",
  );
  assertEquals(lastUsedVersion([]), undefined);
});

function stubFetch(routes: Record<string, string>) {
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = routes[url];
    return Promise.resolve(
      body === undefined
        ? new Response("missing", { status: 404 })
        : new Response(body),
    );
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

const ROUTES = {
  "https://api.github.com/repos/jhuntwork/mere/releases/latest": JSON.stringify(
    { tag_name: "v0.27.0" },
  ),
  "https://github.com/jhuntwork/mere/releases/download/v0.27.0/SHA256SUMS":
    SUMS,
};

function context(
  globalArgs: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  const written: Record<string, unknown> = {};
  const ctx: any = {
    globalArgs,
    written,
    readResource: (name: string) => Promise.resolve(written[name] ?? null),
    readModelData: (_name: string) =>
      Promise.resolve([{ attributes: { mereVersion: "0.23.2" } }]),
    writeResource: (_spec: string, name: string, data: unknown) => {
      written[name] = data;
      return Promise.resolve({ name });
    },
    ...extra,
  };
  return ctx;
}

Deno.test("check reports the approved release as behind the latest", async () => {
  const restore = stubFetch(ROUTES);
  try {
    const ctx = context({ canaryCheckout: "/x", behaviors: ["zsh"] });
    ctx.written.approved = { version: "0.23.2" };
    await model.methods.check.execute({}, ctx);
    const report = ctx.written.report as any;
    assertEquals(report.latest, "0.27.0");
    assertEquals(report.approved, "0.23.2");
    assertEquals(report.behind, true);
    assertEquals(report.behaviors, [{ name: "zsh", lastUsed: "0.23.2" }]);
  } finally {
    restore();
  }
});

async function run(cmd: string, args: string[], cwd?: string) {
  const out = await new Deno.Command(cmd, {
    args,
    cwd,
    stdout: "null",
    stderr: "piped",
  }).output();
  if (!out.success) throw new Error(new TextDecoder().decode(out.stderr));
}

async function checkout(): Promise<{ dir: string; path: string }> {
  const dir = await Deno.makeTempDir();
  await run("git", ["init", "-q", "--bare", "-b", "main", `${dir}/origin.git`]);
  await run("git", ["clone", "-q", `${dir}/origin.git`, `${dir}/merelinux`]);
  const git = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  await run(
    "git",
    [...git, "commit", "-q", "--allow-empty", "-m", "init"],
    `${dir}/merelinux`,
  );
  await run("git", ["push", "-q", "origin", "HEAD:main"], `${dir}/merelinux`);
  return { dir, path: `${dir}/merelinux` };
}

Deno.test("bump approves a release after the canary validates and builds", async () => {
  const restore = stubFetch(ROUTES);
  const { dir, path } = await checkout();
  try {
    const calls: any[] = [];
    const ctx = context({ canaryCheckout: path }, {
      runModel: (call: any) => {
        calls.push(call);
        return Promise.resolve({ ok: true, resources: [] });
      },
    });
    await model.methods.bump.execute({}, ctx);
    assertEquals(calls.map((c) => c.method), ["validate", "build"]);
    assertEquals(calls[0].definition, "merelinux-recipe-validation");
    assertEquals(calls[0].arguments.mereVersion, "0.27.0");
    assertEquals(calls[0].arguments.recipe, "core/autoconf");
    const approved = ctx.written.approved as any;
    assertEquals(approved.version, "0.27.0");
    assertEquals(approved.sha256, { x86_64: A, aarch64: B });
    const leftovers = [...Deno.readDirSync(dir)].filter((e) =>
      e.name.startsWith(".mere-pins-canary-")
    );
    assertEquals(leftovers, []);
  } finally {
    restore();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("bump records nothing when the canary fails to build", async () => {
  const restore = stubFetch(ROUTES);
  const { dir, path } = await checkout();
  try {
    const ctx = context({ canaryCheckout: path }, {
      runModel: (call: any) =>
        Promise.resolve(
          call.method === "build"
            ? { ok: false, error: { message: "compile failed" } }
            : { ok: true, resources: [] },
        ),
    });
    await assertRejects(
      () => model.methods.bump.execute({}, ctx),
      Error,
      "failed to build core/autoconf: compile failed",
    );
    assertEquals(ctx.written.approved, undefined);
    const leftovers = [...Deno.readDirSync(dir)].filter((e) =>
      e.name.startsWith(".mere-pins-canary-")
    );
    assertEquals(leftovers, []);
  } finally {
    restore();
    await Deno.remove(dir, { recursive: true });
  }
});
