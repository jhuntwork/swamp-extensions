import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.12";
import { model, runCheck } from "./mod.ts";
import { PROFILE_NAMES, PROFILES } from "./profiles.ts";

function recorder() {
  const written: Array<{ spec: string; data: Record<string, unknown> }> = [];
  return {
    written,
    context: {
      writeResource: (
        spec: string,
        _name: string,
        data: Record<string, unknown>,
      ) => {
        written.push({ spec, data });
        return Promise.resolve({ name: spec });
      },
    },
  };
}

Deno.test("every profile name has a profile and the reverse", () => {
  assertEquals([...PROFILE_NAMES].sort(), Object.keys(PROFILES).sort());
});

Deno.test("a conforming message is recorded as ok", async () => {
  const { written, context } = recorder();
  await runCheck(
    model.methods.checkCommit.arguments.parse({
      profile: "mere",
      message: "Fix a leak",
    }),
    context,
  );
  assertEquals(written[0].data.ok, true);
});

Deno.test("preparePullRequestBody derives the exact commit body", async () => {
  const { written, context } = recorder();
  await model.methods.preparePullRequestBody.execute(
    model.methods.preparePullRequestBody.arguments.parse({
      body: "",
      commitMessage: "Fix a leak\n\nThe change matters.\n\nFixes #42",
      issue: 42,
      issueAction: "fixes",
    }),
    context,
  );
  assertEquals(written[0].spec, "pullRequestBody");
  assertEquals(
    (written[0].data as { body: string }).body,
    "The change matters.\n\nFixes #42",
  );
});

Deno.test("composeDeliveryText records evidence separately from commit and PR text", async () => {
  const { written, context } = recorder();
  const subject = "herdr-core: upgrade to 0.1.23";
  const rationale = "A static PIE lets hc run without host shared libraries.";
  const checkDetail = "The x86_64 ELF has no interpreter or DT_NEEDED entries.";
  await model.methods.composeDeliveryText.execute(
    model.methods.composeDeliveryText.arguments.parse({
      subject,
      rationale,
      checkName: "recipe-validation",
      checkDetail,
    }),
    context,
  );
  assertEquals(written[0].spec, "deliveryText");
  assertEquals(written[0].data.commitMessage, `${subject}\n\n${rationale}`);
  assertEquals(written[0].data.title, subject);
  assertEquals(written[0].data.rationale, rationale);
  assertEquals(written[0].data.evidence, {
    checkName: "recipe-validation",
    checkDetail,
  });
});

Deno.test("model records the current issue-action contract", () => {
  assertEquals(model.version, "2026.12.06.1");
  assertEquals("preparePullRequestBody" in model.methods, true);
  assertEquals("composeDeliveryText" in model.methods, true);
});

Deno.test("commit-check resources accept records from the previous schema", () => {
  const oldRecord = model.resources.commitCheck.schema.parse({
    profile: "mere",
    ok: true,
    subject: "Fix a leak",
    violations: [],
    checkedExistingCommit: false,
    descriptionStyle: "markdown",
    schemaVersion: 1,
  });
  assertEquals(oldRecord.issue, 0);
  assertEquals(oldRecord.issueAction, "reference");
});

Deno.test("violations are recorded first and then thrown", async () => {
  const { written, context } = recorder();
  await assertRejects(
    () =>
      runCheck(
        model.methods.checkCommit.arguments.parse({
          profile: "merelinux",
          message: "Fix a leak\n\nA body.\n\nAll tests pass.",
        }),
        context,
      ),
    Error,
    "commit standards (merelinux)",
  );
  assertEquals(written[0].data.ok, false);
});

Deno.test("an unknown profile is rejected before any check", () => {
  assertEquals(
    model.methods.checkCommit.arguments.safeParse({
      profile: "other",
      message: "x",
    }).success,
    false,
  );
});

Deno.test("packaged workflow composes rationale separately from validation evidence", async () => {
  const text = await Deno.readTextFile(
    new URL("./deliver-change.yaml", import.meta.url),
  );
  const workflow = parse(text) as {
    inputs: { properties: Record<string, unknown> };
  };
  assertEquals("commitMessage" in workflow.inputs.properties, false);
  assertEquals("body" in workflow.inputs.properties, false);
  assertEquals("title" in workflow.inputs.properties, true);
  assertEquals("rationale" in workflow.inputs.properties, true);
  const at = (needle: string) => text.indexOf(needle);
  assertEquals(at("name: compose-text") < at("name: prepare-body"), true);
  assertEquals(at("name: assert-text-contract") < at("name: commit"), true);
  assertEquals(at("name: check-message") < at("name: commit"), true);
  assertEquals(at("name: verify-commit") < at("name: push"), true);
  assertEquals(at("name: assert-scoped") < at("name: plan-pr"), true);
  assertEquals(text.includes("methodName: composeDeliveryText"), true);
  assertEquals(text.includes("subject: ${{ inputs.title }}"), true);
  assertEquals(text.includes("rationale: ${{ inputs.rationale }}"), true);
  assertEquals(text.includes("checkDetail: ${{ inputs.checkDetail }}"), true);
  assertEquals(text.includes("message: ${{ inputs.checkDetail }}"), false);
  assertEquals(
    text.includes("commitMessage: ${{ inputs.checkDetail }}"),
    false,
  );
  assertEquals(text.includes("inputs.commitMessage"), false);
  assertEquals(text.includes("inputs.body"), false);
  assertEquals(text.includes("attributes.evidence.checkDetail"), true);
  assertEquals(text.includes("force: false"), true);
  assertEquals(text.includes("force: true"), false);
});

Deno.test("each profile records the PR description style it opts into", async () => {
  for (
    const [profile, style] of [["mere", "markdown"], ["merelinux", "markdown"]]
  ) {
    const { written, context } = recorder();
    await runCheck(
      model.methods.checkCommit.arguments.parse({
        profile,
        message: "Fix a leak",
      }),
      context,
    );
    assertEquals(written[0].data.descriptionStyle, style, profile);
  }
});
