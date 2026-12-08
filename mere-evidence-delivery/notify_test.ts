import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createNotifyExtension } from "./notify.ts";

const head = "a".repeat(40);
const repo = "jhuntwork/merelinux";
const context = {
  globalArgs: {
    repository: repo,
    expectedActor: "maintainer",
    authMode: "gh",
    baseBranch: "main",
  },
  logger: { info() {} },
  writeResource: (_spec: string, _name: string, value: unknown) =>
    Promise.resolve(value),
};

function mockGh(actualHead: string) {
  const calls: string[][] = [];
  const extension = createNotifyExtension((args) => {
    calls.push(args);
    const content = calls.length === 1
      ? "maintainer\n"
      : calls.length === 2
      ? JSON.stringify({
        state: "open",
        head: { sha: actualHead },
        base: { ref: "main", repo: { full_name: repo } },
      })
      : "";
    return Promise.resolve(content);
  });
  return { calls, notify: extension.methods[0].notifyRecipeEvidence.execute };
}

Deno.test("notifier dispatches for the current head after checking actor and PR", async () => {
  const { calls, notify } = mockGh(head);
  const result = await notify({ pullRequest: 42, head }, context);
  assertEquals(result.dataHandles, [{ pullRequest: 42, head }]);
  assertEquals(calls[2].slice(3), [
    "--method",
    "POST",
    `repos/${repo}/dispatches`,
    "-f",
    "event_type=recipe-evidence-published",
    "-f",
    "client_payload[pull_request]=42",
    "-f",
    `client_payload[head]=${head}`,
  ]);
});

Deno.test("notifier does not dispatch after PR head changes", async () => {
  const { calls, notify } = mockGh("b".repeat(40));
  await assertRejects(
    () => notify({ pullRequest: 42, head }, context),
    Error,
    "PR head changed",
  );
  assertEquals(calls.length, 2);
});
