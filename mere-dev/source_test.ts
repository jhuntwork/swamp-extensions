import { assertEquals, assertRejects } from "./lib/assert_test.ts";
import { downloadArtifact, model } from "./source.ts";

Deno.test("source hashes streamed bytes and stores the exact artifact", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const fetcher: typeof fetch = () =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("a"));
              controller.enqueue(new TextEncoder().encode("bc"));
              controller.close();
            },
          }),
        ),
      );
    const result = await downloadArtifact(
      "https://example.org/source",
      dir,
      new AbortController().signal,
      fetcher,
    );
    assertEquals(
      result.blake3,
      "6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85",
    );
    assertEquals(result.bytes, 3);
    assertEquals(await Deno.readTextFile(result.path), "abc");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("source removes partial downloads on a stream failure", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const fetcher: typeof fetch = () =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error("broken stream"));
            },
          }),
        ),
      );
    await assertRejects(
      () =>
        downloadArtifact(
          "https://example.org/source",
          dir,
          new AbortController().signal,
          fetcher,
        ),
      Error,
      "broken stream",
    );
    const entries = [];
    for await (const entry of Deno.readDir(dir)) entries.push(entry.name);
    assertEquals(entries, ["by-url"]);
    for await (const entry of Deno.readDir(`${dir}/by-url`)) {
      throw new Error(`unexpected cache entry ${entry.name}`);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("source refuses insecure URLs before any fetch", async () => {
  await assertRejects(
    () =>
      downloadArtifact(
        "http://example.org/source",
        "/unused",
        new AbortController().signal,
      ),
    Error,
    "HTTPS",
  );
});

Deno.test("source follows HTTPS redirects and refuses downgrade", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const fetcher: typeof fetch = (input) => {
      const url = String(input);
      if (url === "https://example.org/a") {
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: "https://cdn.example.org/b" },
          }),
        );
      }
      if (url === "https://cdn.example.org/b") {
        return Promise.resolve(new Response("abc"));
      }
      return Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { location: "http://evil.example.org/c" },
        }),
      );
    };
    const signal = new AbortController().signal;
    const result = await downloadArtifact(
      "https://example.org/a",
      dir,
      signal,
      fetcher,
    );
    assertEquals(result.resolvedUrl, "https://cdn.example.org/b");
    assertEquals(result.bytes, 3);
    await assertRejects(
      () => downloadArtifact("https://example.org/z", dir, signal, fetcher),
      Error,
      "HTTPS",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("source reuses a verified cache and re-downloads a corrupted one", async () => {
  const dir = await Deno.makeTempDir();
  try {
    let calls = 0;
    const fetcher: typeof fetch = () => {
      calls++;
      return Promise.resolve(new Response("abc"));
    };
    const signal = new AbortController().signal;
    const url = "https://example.org/source";
    const first = await downloadArtifact(url, dir, signal, fetcher);
    assertEquals(first.cached, false);
    const second = await downloadArtifact(url, dir, signal, fetcher);
    assertEquals(second.cached, true);
    assertEquals(second.blake3, first.blake3);
    assertEquals(calls, 1);
    await Deno.writeTextFile(first.path, "tampered");
    const third = await downloadArtifact(url, dir, signal, fetcher);
    assertEquals(third.cached, false);
    assertEquals(await Deno.readTextFile(third.path), "abc");
    assertEquals(calls, 2);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("scanAdvisories writes one advisory per pending bump and skips current recipes", async () => {
  const upstream = (
    name: string,
    current: string,
    latest: string,
    url = "",
  ) => ({
    attributes: {
      name,
      currentVersion: current,
      latestVersion: latest,
      latestInSeries: latest,
      isNewer: current !== latest,
      provider: "github",
      candidateUrl: url,
      checkedAt: "2026-12-09T00:00:00Z",
      durationMs: 1,
      schemaVersion: 1,
    },
  });
  const written: Record<string, Record<string, unknown>> = {};
  const fetcher: typeof fetch = (input, init) => {
    if (String(input).includes("/v1/query")) {
      const body = JSON.parse(String(init?.body));
      const hit = body.package.name === "vim" && body.version === "1.0";
      return Promise.resolve(Response.json({
        vulns: hit || (body.package.name === "curl" && !body.version)
          ? [{ id: "ALPINE-CVE-2026-1" }]
          : [],
      }));
    }
    return Promise.resolve(Response.json([]));
  };
  const context = {
    signal: new AbortController().signal,
    globalArgs: { githubToken: "t", anityaBaseUrl: "https://example.org" },
    fetcher,
    readModelData: () =>
      Promise.resolve([
        upstream("vim", "1.0", "1.1"),
        upstream("curl", "8.0", "8.1"),
        upstream("libdrm", "2.4.1", "2.4.2"),
        upstream("same", "3.0", "3.0"),
      ]),
    writeResource: (
      _spec: string,
      name: string,
      data: Record<string, unknown>,
    ) => {
      written[name] = data;
      return Promise.resolve({ name });
    },
  };
  // deno-lint-ignore no-explicit-any
  const method = (model.methods as any).scanAdvisories;
  const args = method.arguments.parse({ ecosystems: ["Alpine:v3.23"] });
  const result = await method.execute(args, context);
  assertEquals(result.dataHandles.length, 3);
  assertEquals(Object.keys(written).sort(), [
    "advisory-curl",
    "advisory-libdrm",
    "advisory-vim",
  ]);
  assertEquals(written["advisory-vim"].status, "fixed");
  assertEquals(written["advisory-curl"].status, "none-known");
  assertEquals(written["advisory-libdrm"].status, "no-data");
});

Deno.test("scanAdvisories fails when the upstream binding has no data", async () => {
  // deno-lint-ignore no-explicit-any
  const method = (model.methods as any).scanAdvisories;
  await assertRejects(
    () =>
      method.execute(method.arguments.parse({}), {
        signal: new AbortController().signal,
        globalArgs: { githubToken: "t", anityaBaseUrl: "https://example.org" },
        readModelData: () => Promise.resolve([]),
        writeResource: () => Promise.reject(new Error("unexpected")),
      }),
    Error,
    "run its scanLatest first",
  );
});
