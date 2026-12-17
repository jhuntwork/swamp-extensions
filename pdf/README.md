# @jeremy/pdf

Render local HTML files to PDF with [WeasyPrint](https://weasyprint.org), and
keep a record of each render as swamp data.

## Tools Required

- Python 3 with `weasyprint` installed. A virtualenv works:

  ```bash
  python3 -m venv ~/.local/share/venvs/weasyprint
  ~/.local/share/venvs/weasyprint/bin/pip install weasyprint
  ```

  WeasyPrint needs Pango 1.44 or later on the system.

## Usage

```bash
swamp extension pull @jeremy/pdf

# Default interpreter is python3 on PATH; point it at a virtualenv if needed
swamp model create @jeremy/pdf pdf \
  --global-arg python=$HOME/.local/share/venvs/weasyprint/bin/python3

# Confirm WeasyPrint can be imported
swamp model method run pdf check
```

### Render a file

```bash
swamp model method run pdf renderHtml \
  --input source=/path/to/resume.html \
  --input output=/path/to/resume.pdf \
  --input expectedPages=2
```

| Argument        | Default | Meaning                                                                        |
| --------------- | ------- | ------------------------------------------------------------------------------ |
| `source`        |         | Absolute path of the HTML file                                                 |
| `output`        | none    | Absolute path to also write the PDF to                                         |
| `overwrite`     | `false` | Replace an existing file at `output`; without it, an existing file is refused  |
| `expectedPages` | none    | Fail unless the PDF has exactly this many pages; nothing is written on failure |
| `allowNetwork`  | `false` | Let WeasyPrint fetch `http(s)` and other non-local URLs                        |

Page size and margins come from the document's CSS `@page` rule.

## Data

Renders are named after the source file's stem (`resume.html` → `resume`), so
rendering the same file again adds a new version:

- `render` resource `render-<stem>`: `pages`, `pageWidthPt`, `pageHeightPt`,
  `bytes`, `sourceSha256`, `pdfSha256`, `output`, `allowNetwork`,
  `weasyprintVersion` and `warnings`.
- `pdf` file `pdf-<stem>`: the PDF itself.
- `check` resource `check-weasyprint`: `python`, `available`,
  `weasyprintVersion` and `error`, from the `check` method.

Two sources with the same file name in different directories share a name;
use a separate behavior instance for each if their histories should stay apart.

```bash
swamp data query 'modelName == "pdf" && specName == "render"' \
  --select '{"name": name, "pages": attributes.pages}'
```

## Network access

By default only `file:` and `data:` URLs referenced by the document are loaded.
Remote images, stylesheets and fonts are skipped, and each one is listed in
`warnings` as `URI uses disallowed protocol`. The render still completes. Pass
`allowNetwork=true` to fetch them.

## Subprocess

Each method runs the configured interpreter once, as
`<python> -I -c <script> [args]`, with an argument array and no shell. The
scripts are fixed in `mod.ts`. The only other arguments are the source path and
a temporary output path (both absolute; `source` is validated) and a `0`/`1`
network flag. `-I` keeps the interpreter from loading modules from the current
directory or user site-packages, so install WeasyPrint into a virtualenv or the
system Python, not with `pip install --user`.

## Limitations

WeasyPrint is a print-oriented CSS engine, not a browser. It runs no
JavaScript, and its support for some modern layout features is partial. It
suits documents such as resumes, reports and letters; pages built with
JavaScript need a browser-based renderer.

## Tests

```bash
PDF_TEST_PYTHON=$HOME/.local/share/venvs/weasyprint/bin/python3 \
  deno test --allow-read --allow-write --allow-run --allow-env mod_test.ts
```

Tests that render are skipped when `PDF_TEST_PYTHON` (default `python3`) cannot
import WeasyPrint.

## License

MIT
