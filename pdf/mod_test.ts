import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { collectWarnings, model, safeInstanceName } from "./mod.ts";

// End-to-end tests need a Python that can import weasyprint. Point
// PDF_TEST_PYTHON at one (for example a virtualenv's bin/python3); they are
// skipped when it is missing.
const python = Deno.env.get("PDF_TEST_PYTHON") ?? "python3";
const haveWeasyprint = (() => {
  try {
    // Probe for weasyprint so tests that render can be skipped without it.
    // swamp-quality-ignore deno-command
    return new Deno.Command(python, {
      args: ["-I", "-c", "import weasyprint"],
      stdout: "null",
      stderr: "null",
    })
      .outputSync().success;
  } catch {
    return false;
  }
})();

function fakeContext() {
  const resources: Record<string, Record<string, unknown>> = {};
  const files: Record<string, Uint8Array> = {};
  return {
    resources,
    files,
    ctx: {
      logger: { info: () => {} },
      globalArgs: { python },
      writeResource: (
        spec: string,
        name: string,
        data: Record<string, unknown>,
      ) => {
        resources[`${spec}/${name}`] = data;
        return Promise.resolve({ name });
      },
      createFileWriter: (spec: string, name: string) => ({
        writeAll: (content: Uint8Array) => {
          files[`${spec}/${name}`] = content;
          return Promise.resolve({ name });
        },
      }),
    },
  };
}

async function writeHtml(dir: string, body: string): Promise<string> {
  const path = `${dir}/test doc.html`;
  await Deno.writeTextFile(
    path,
    `<!DOCTYPE html><html><head><style>@page { size: A4; }</style></head><body>${body}</body></html>`,
  );
  return path;
}

Deno.test("safeInstanceName keeps the file stem and replaces unsafe characters", () => {
  assertEquals(safeInstanceName("/tmp/My Resume (v2).html"), "My-Resume-v2");
  assertEquals(safeInstanceName("/tmp/report.final.html"), "report.final");
  assertEquals(safeInstanceName("/tmp/.html"), "document");
});

Deno.test("collectWarnings merges, trims and removes repeats", () => {
  assertEquals(collectWarnings(["a", " b "], "b\n\nc"), ["a", "b", "c"]);
});

Deno.test({
  name:
    "renderHtml renders, records, writes output and blocks network by default",
  ignore: !haveWeasyprint,
  fn: async () => {
    const dir = await Deno.makeTempDir();
    try {
      // 192.0.2.0/24 is reserved for documentation; it must never be fetched.
      const source = await writeHtml(
        dir,
        `<p>Hello</p><img src="http://192.0.2.1/x.png">`,
      );
      const output = `${dir}/out.pdf`;
      const { ctx, resources, files } = fakeContext();
      await model.methods.renderHtml.execute({
        source,
        output,
        expectedPages: 1,
      }, ctx);

      const record = resources["render/render-test-doc"];
      assertEquals(record.pages, 1);
      assertEquals(record.pageWidthPt, 595.28);
      assertEquals(record.allowNetwork, false);
      assert(
        (record.warnings as string[]).some((w) =>
          w.includes("disallowed protocol")
        ),
        `expected a blocked-URL warning, got ${
          JSON.stringify(record.warnings)
        }`,
      );
      const pdf = await Deno.readFile(output);
      assertEquals(new TextDecoder().decode(pdf.subarray(0, 5)), "%PDF-");
      assertEquals(files["pdf/pdf-test-doc"].length, pdf.length);
      assertEquals(record.bytes, pdf.length);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "renderHtml writes nothing when the page count is wrong",
  ignore: !haveWeasyprint,
  fn: async () => {
    const dir = await Deno.makeTempDir();
    try {
      const source = await writeHtml(dir, "<p>One page</p>");
      const output = `${dir}/out.pdf`;
      const { ctx, resources, files } = fakeContext();
      await assertRejects(
        () =>
          model.methods.renderHtml.execute(
            { source, output, expectedPages: 2 },
            ctx,
          ),
        Error,
        "expected 2 pages, got 1",
      );
      assertEquals(Object.keys(resources), []);
      assertEquals(Object.keys(files), []);
      await assertRejects(() => Deno.stat(output), Deno.errors.NotFound);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name: "renderHtml refuses to replace an existing output without overwrite",
  ignore: !haveWeasyprint,
  fn: async () => {
    const dir = await Deno.makeTempDir();
    try {
      const source = await writeHtml(dir, "<p>Hi</p>");
      const output = `${dir}/out.pdf`;
      await Deno.writeTextFile(output, "keep me");
      const { ctx } = fakeContext();
      await assertRejects(
        () => model.methods.renderHtml.execute({ source, output }, ctx),
        Error,
        "pass overwrite=true",
      );
      assertEquals(await Deno.readTextFile(output), "keep me");
      await model.methods.renderHtml.execute({
        source,
        output,
        overwrite: true,
      }, ctx);
      assertEquals(
        new TextDecoder().decode((await Deno.readFile(output)).subarray(0, 5)),
        "%PDF-",
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test("check fails and records the reason when the interpreter is missing", async () => {
  const { ctx, resources } = fakeContext();
  ctx.globalArgs = { python: "/nonexistent/python3" };
  await assertRejects(
    () => model.methods.check.execute({}, ctx),
    Error,
    "not available",
  );
  const record = resources["check/check-weasyprint"];
  assertEquals(record.available, false);
  assert(String(record.error).includes("not found"));
});

Deno.test({
  name: "check reports the weasyprint version",
  ignore: !haveWeasyprint,
  fn: async () => {
    const { ctx, resources } = fakeContext();
    await model.methods.check.execute({}, ctx);
    assertEquals(resources["check/check-weasyprint"].available, true);
    assert(
      typeof resources["check/check-weasyprint"].weasyprintVersion === "string",
    );
  },
});

Deno.test("data names for the three specs can never collide", () => {
  // render-<stem>, pdf-<stem> and check-weasyprint: a stem cannot make one
  // spec's name equal another's, because each prefix is fixed per spec.
  for (
    const stem of ["x", "x-pdf", "pdf-x", "weasyprint", "check-weasyprint"]
  ) {
    const name = safeInstanceName(`/tmp/${stem}.html`);
    assert(`render-${name}` !== "check-weasyprint");
    assert(!`render-${name}`.startsWith("pdf-"));
    assert(!`pdf-${name}`.startsWith("render-"));
  }
});

Deno.test({
  name:
    "renderHtml refuses an output path in a missing directory before rendering",
  ignore: !haveWeasyprint,
  fn: async () => {
    const dir = await Deno.makeTempDir();
    try {
      const source = await writeHtml(dir, "<p>Hi</p>");
      const { ctx, resources, files } = fakeContext();
      await assertRejects(
        () =>
          model.methods.renderHtml.execute({
            source,
            output: `${dir}/missing/out.pdf`,
          }, ctx),
        Error,
        "does not exist",
      );
      assertEquals(Object.keys(resources), []);
      assertEquals(Object.keys(files), []);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});
