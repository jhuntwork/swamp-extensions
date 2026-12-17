import { z } from "npm:zod@4.4.3";

// Render local HTML files to PDF with WeasyPrint.
//
// WeasyPrint runs in a Python interpreter given by the `python` global
// argument (default `python3` on PATH), so it can live in a virtualenv. Each
// render stores the PDF as file data and a `render` record with the page
// count, page size, hashes and WeasyPrint's warnings.
//
// Network fetches are off by default: only file: and data: URLs referenced by
// the document are loaded. A blocked resource is skipped and reported as a
// warning; the render still completes.

/** Global arguments: which Python interpreter runs WeasyPrint. */
export const GlobalArgs = z.object({
  python: z.string().min(1).default("python3").describe(
    "Python interpreter that can import weasyprint, such as a virtualenv's bin/python3",
  ),
});

const AbsolutePath = z.string().regex(/^\//, "must be an absolute path");

/** Arguments of `renderHtml`. */
export const RenderArgs = z.object({
  source: AbsolutePath.describe("Absolute path of the HTML file to render"),
  output: AbsolutePath.optional().describe(
    "Absolute path to also write the PDF to; an existing file is refused unless overwrite is true",
  ),
  overwrite: z.boolean().default(false).describe(
    "Replace an existing file at output",
  ),
  expectedPages: z.number().int().positive().optional().describe(
    "Fail, and write nothing to output, unless the PDF has exactly this many pages",
  ),
  allowNetwork: z.boolean().default(false).describe(
    "Let WeasyPrint fetch http(s) and other non-local URLs the document references",
  ),
});

/** The `render` resource written for each successful render. */
export const RenderRecord = z.object({
  source: z.string(),
  sourceSha256: z.string(),
  output: z.string().nullable(),
  pdfSha256: z.string(),
  bytes: z.number(),
  pages: z.number(),
  pageWidthPt: z.number(),
  pageHeightPt: z.number(),
  allowNetwork: z.boolean(),
  weasyprintVersion: z.string(),
  warnings: z.array(z.string()),
});

/** The `check` resource: whether the interpreter can import WeasyPrint. */
export const CheckRecord = z.object({
  python: z.string(),
  available: z.boolean(),
  weasyprintVersion: z.string().nullable(),
  error: z.string().nullable(),
});

const CHECK_SCRIPT = `
import json, weasyprint
print(json.dumps({"version": weasyprint.__version__}))
`;

// argv: source, pdf path, "1" to allow network or "0" to block it
const RENDER_SCRIPT = `
import sys, json, logging, io
import weasyprint
from weasyprint import HTML

source, target, allow = sys.argv[1], sys.argv[2], sys.argv[3] == "1"
LOCAL = {"file", "data"}

fetcher = None
if not allow:
    try:
        from weasyprint.urls import URLFetcher
        fetcher = URLFetcher(allowed_protocols=LOCAL)
    except ImportError:
        from weasyprint import default_url_fetcher
        def fetcher(url, *args, **kwargs):
            if url.split(":", 1)[0].lower() not in LOCAL:
                raise ValueError(f"URI uses disallowed protocol: {url}")
            return default_url_fetcher(url, *args, **kwargs)

buf = io.StringIO()
handler = logging.StreamHandler(buf)
handler.setLevel(logging.WARNING)
logging.getLogger("weasyprint").addHandler(handler)

doc = HTML(filename=source, url_fetcher=fetcher).render()
doc.write_pdf(target)
page = doc.pages[0]
print(json.dumps({
    "pages": len(doc.pages),
    "pageWidthPt": round(page.width * 0.75, 2),
    "pageHeightPt": round(page.height * 0.75, 2),
    "version": weasyprint.__version__,
    "warnings": [l for l in buf.getvalue().splitlines() if l.strip()],
}))
`;

const RenderOutput = z.object({
  pages: z.number().int().positive(),
  pageWidthPt: z.number(),
  pageHeightPt: z.number(),
  version: z.string(),
  warnings: z.array(z.string()),
});

/** Lowercase hex SHA-256 of a byte array. */
export async function sha256Hex(
  bytes: Uint8Array<ArrayBuffer>,
): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Data name for a source path: its file name without extension, made safe. */
export function safeInstanceName(path: string): string {
  const base = path.split("/").pop() ?? "";
  const stem = base.replace(/\.[^.]*$/, "").replace(/[^A-Za-z0-9_.-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  return stem || "document";
}

/** WeasyPrint's warnings, from its logger and stderr, without repeats. */
export function collectWarnings(logged: string[], stderr: string): string[] {
  const lines = [...logged, ...stderr.split("\n")].map((l) => l.trim()).filter(
    Boolean,
  );
  return [...new Set(lines)];
}

// Runs the interpreter in isolated mode (-I) with an argv array, never a
// shell. The only arguments are -c with one of this module's fixed scripts, the
// source and temporary output paths (absolute, validated by RenderArgs) and a
// "0"/"1" network flag.
async function runPython(python: string, args: string[]) {
  let out: Deno.CommandOutput;
  try {
    // swamp-quality-ignore deno-command
    out = await new Deno.Command(python, {
      args: ["-I", ...args],
      stdout: "piped",
      stderr: "piped",
    })
      .output();
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) {
      throw new Error(
        `python interpreter not found: ${python} (set the python global argument)`,
      );
    }
    throw e;
  }
  return {
    code: out.code,
    stdout: new TextDecoder().decode(out.stdout),
    stderr: new TextDecoder().decode(out.stderr).trim(),
  };
}

type DataHandle = unknown;
type Logger = {
  info: (message: string, properties?: Record<string, unknown>) => void;
};
type Context = {
  logger: Logger;
  globalArgs: z.input<typeof GlobalArgs>;
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<DataHandle>;
  createFileWriter: (spec: string, name: string) => {
    writeAll: (content: Uint8Array) => Promise<DataHandle>;
  };
};

/** The `@jeremy/pdf` behavior type: `check` and `renderHtml`. */
export const model = {
  type: "@jeremy/pdf",
  version: "2026.12.17.1",
  globalArguments: GlobalArgs,
  resources: {
    render: {
      description:
        "One HTML-to-PDF render: page count, page size, hashes and WeasyPrint warnings",
      schema: RenderRecord,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    check: {
      description:
        "Whether the configured Python can import WeasyPrint, and its version",
      schema: CheckRecord,
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  files: {
    pdf: {
      description: "A rendered PDF",
      contentType: "application/pdf",
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    check: {
      description:
        "Check that the configured Python can import WeasyPrint. Records the result and fails when it cannot.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Context) => {
        const { python } = GlobalArgs.parse(ctx.globalArgs ?? {});
        ctx.logger.info("Checking weasyprint via {python}", { python });
        let record: z.infer<typeof CheckRecord>;
        try {
          const out = await runPython(python, ["-c", CHECK_SCRIPT]);
          record = out.code === 0
            ? {
              python,
              available: true,
              weasyprintVersion: JSON.parse(out.stdout).version,
              error: null,
            }
            : {
              python,
              available: false,
              weasyprintVersion: null,
              error: out.stderr.split("\n").pop() ?? "",
            };
        } catch (e) {
          record = {
            python,
            available: false,
            weasyprintVersion: null,
            error: (e as Error).message,
          };
        }
        const handle = await ctx.writeResource(
          "check",
          "check-weasyprint",
          CheckRecord.parse(record),
        );
        if (!record.available) {
          throw new Error(
            `weasyprint is not available via ${python}: ${record.error}`,
          );
        }
        ctx.logger.info("weasyprint {version} is available via {python}", {
          version: record.weasyprintVersion,
          python,
        });
        return { dataHandles: [handle] };
      },
    },
    renderHtml: {
      description:
        "Render a local HTML file to PDF with WeasyPrint. Stores the PDF and a render record (pages, page size, hashes, warnings); can also write the PDF to a path and check the page count. Only local (file:, data:) resources are loaded unless allowNetwork is true.",
      arguments: RenderArgs,
      execute: async (rawArgs: z.input<typeof RenderArgs>, ctx: Context) => {
        const args = RenderArgs.parse(rawArgs);
        const { python } = GlobalArgs.parse(ctx.globalArgs ?? {});
        ctx.logger.info("Rendering {source} to PDF", {
          source: args.source,
          allowNetwork: args.allowNetwork,
        });
        const sourceBytes = await Deno.readFile(args.source);

        if (args.output) {
          const dir = args.output.slice(0, args.output.lastIndexOf("/")) || "/";
          const isDir = await Deno.stat(dir).then(
            (s) => s.isDirectory,
            () => false,
          );
          if (!isDir) {
            throw new Error(`output directory ${dir} does not exist`);
          }
        }
        if (args.output && !args.overwrite) {
          const exists = await Deno.lstat(args.output).then(
            () => true,
            () => false,
          );
          if (exists) {
            throw new Error(
              `${args.output} exists; pass overwrite=true to replace it`,
            );
          }
        }

        const tmpDir = await Deno.makeTempDir({ prefix: "swamp-pdf-" });
        let info: z.infer<typeof RenderOutput>;
        let stderr: string;
        let pdfBytes: Uint8Array<ArrayBuffer>;
        try {
          const pdfPath = `${tmpDir}/out.pdf`;
          const out = await runPython(python, [
            "-c",
            RENDER_SCRIPT,
            args.source,
            pdfPath,
            args.allowNetwork ? "1" : "0",
          ]);
          stderr = out.stderr;
          if (out.code !== 0) {
            throw new Error(
              `weasyprint failed (exit ${out.code}): ${stderr.slice(-2000)}`,
            );
          }
          info = RenderOutput.parse(JSON.parse(out.stdout));
          pdfBytes = await Deno.readFile(pdfPath);
        } finally {
          await Deno.remove(tmpDir, { recursive: true });
        }

        if (
          args.expectedPages !== undefined && info.pages !== args.expectedPages
        ) {
          throw new Error(
            `expected ${args.expectedPages} pages, got ${info.pages}; nothing was written`,
          );
        }

        const name = safeInstanceName(args.source);
        const pdfHandle = await ctx.createFileWriter("pdf", `pdf-${name}`)
          .writeAll(pdfBytes);
        const record = RenderRecord.parse({
          source: args.source,
          sourceSha256: await sha256Hex(sourceBytes),
          output: args.output ?? null,
          pdfSha256: await sha256Hex(pdfBytes),
          bytes: pdfBytes.length,
          pages: info.pages,
          pageWidthPt: info.pageWidthPt,
          pageHeightPt: info.pageHeightPt,
          allowNetwork: args.allowNetwork,
          weasyprintVersion: info.version,
          warnings: collectWarnings(info.warnings, stderr),
        });
        const renderHandle = await ctx.writeResource(
          "render",
          `render-${name}`,
          record,
        );
        if (args.output) await Deno.writeFile(args.output, pdfBytes);
        ctx.logger.info("Rendered {source}: {pages} pages, {bytes} bytes", {
          source: args.source,
          pages: record.pages,
          bytes: record.bytes,
          output: record.output,
          warnings: record.warnings.length,
        });
        return { dataHandles: [pdfHandle, renderHandle] };
      },
    },
  },
};
