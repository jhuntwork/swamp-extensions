import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import {
  checkCommit,
  checkMessage,
  inflections,
  REPORT_VOICE,
  SUBJECT_VERBS,
} from "./commit_policy.ts";
import { model, runCheck } from "./mod.ts";
import { PROFILES, rulesFor, styleFor } from "./profiles.ts";
import {
  BAD_MESSAGE,
  describeStandards,
  GOOD_GENERAL_MESSAGE,
  GOOD_RECIPE_MESSAGE,
} from "./standards.ts";

const check = (
  profile: keyof typeof PROFILES,
  style: "general" | "recipe",
  message: string,
) => checkCommit({ message }, rulesFor(profile, style));

const mentions = (violations: string[], text: string) =>
  violations.some((violation) => violation.includes(text));

function recorder() {
  const written: Array<
    { spec: string; name: string; data: Record<string, unknown> }
  > = [];
  return {
    written,
    context: {
      writeResource: (
        spec: string,
        name: string,
        data: Record<string, unknown>,
      ) => {
        written.push({ spec, name, data });
        return Promise.resolve({ name });
      },
    },
  };
}

Deno.test("a recipe-only change follows the recipe standard and anything else the general one", () => {
  const recipe = [
    "recipes/extra/expat/recipe.kdl",
    "recipes/extra/expat/smoke.json",
  ];
  assertEquals(styleFor("merelinux", { paths: recipe }), "recipe");
  assertEquals(
    styleFor("merelinux", {
      paths: [...recipe, ".github/workflows/build.yaml"],
    }),
    "general",
  );
  assertEquals(
    styleFor("merelinux", { paths: ["test/qemu/README.md"] }),
    "general",
  );
  assertEquals(styleFor("merelinux"), "recipe");
  assertEquals(styleFor("merelinux", { paths: [] }), "recipe");
  // A path that climbs out of recipes/ is not a recipe path.
  assertEquals(
    styleFor("merelinux", {
      paths: ["recipes/../.github/workflows/build.yaml"],
    }),
    "general",
  );
  assertEquals(
    styleFor("merelinux", { style: "general", paths: recipe }),
    "general",
  );
  assertEquals(styleFor("mere", { paths: ["src/install.zig"] }), "general");
  assertEquals(styleFor("mere"), "general");
  assertThrows(
    () => styleFor("mere", { style: "recipe" }),
    Error,
    "no recipe standard",
  );
});

Deno.test("recipe subjects keep their prefix and length; general subjects are short commands", () => {
  const prefixed = "expat: upgrade to 2.11.0";
  assertEquals(check("merelinux", "recipe", prefixed), []);
  assertEquals(
    mentions(check("merelinux", "general", prefixed), "lower-case"),
    true,
  );
  const sixty = `Bump ${"x".repeat(55)}`;
  assertEquals(check("merelinux", "recipe", sixty), []);
  assertEquals(
    mentions(check("merelinux", "general", sixty), "the limit is 50"),
    true,
  );
  assertEquals(check("merelinux", "general", "Bump expat to 2.11.0"), []);
  assertEquals(check("mere", "general", "Bump expat to 2.11.0"), []);
});

Deno.test("a general subject must be a command", () => {
  for (
    const subject of [
      "Added a lock",
      "Adds a lock",
      "Adding a lock",
      "Fixes the lock",
      "Fixed the lock",
      "Bumped expat",
      "Made the lock safe",
      "Making the lock safe",
      "Dropped the lock",
      "Stopping the lock",
      "Cutting the lock",
      "added a lock",
    ]
  ) {
    assertEquals(check("mere", "general", subject).length > 0, true, subject);
  }
  for (
    const subject of [
      "Add a lock",
      "Fix the lock",
      "Bump expat to 2.11.0",
      "Make the lock safe",
      "Drop the lock",
      "Stop the lock leaking",
      "Cut the lock",
      "Use the lock",
      "Update the lock",
      "Feature flags stay off by default",
      "\u{1F41B} Fix the lock",
    ]
  ) {
    assertEquals(check("mere", "general", subject), [], subject);
  }
});

Deno.test("every listed verb has distinct inflections that are refused", () => {
  for (const verb of SUBJECT_VERBS) {
    for (const form of inflections(verb)) {
      const subject = `${form[0].toUpperCase()}${form.slice(1)} the lock`;
      assertEquals(
        mentions(check("mere", "general", subject), "as a command"),
        true,
        subject,
      );
    }
    assertEquals(inflections(verb).includes(verb), false, verb);
  }
});

Deno.test("body lines are wrapped at 72, except URLs and code", () => {
  const ok = "x".repeat(72);
  const long = "x".repeat(73);
  assertEquals(check("mere", "general", `Fix a leak\n\n${ok}`), []);
  const violations = check(
    "mere",
    "general",
    `Fix a leak\n\nshort\n${long}\n${long}`,
  );
  assertEquals(mentions(violations, "2 line(s) longer than 72"), true);
  assertEquals(mentions(violations, "line 4 has 73"), true);
  const url = `https://example.org/${"a".repeat(120)}`;
  assertEquals(check("mere", "general", `Fix a leak\n\nSee ${url}`), []);
  assertEquals(check("mere", "general", `Fix a leak\n\n${url}`), []);
  assertEquals(
    check(
      "mere",
      "general",
      `Fix a leak\n\n\`\`\`\n${long}${long}\n\`\`\`\n\nDone.`,
    ),
    [],
  );
  assertEquals(
    check("mere", "general", `Fix a leak\n\n    ${long}${long}`),
    [],
  );
  assertEquals(
    check("merelinux", "recipe", `jq: upgrade to 1.8.2\n\n${long}`).length,
    1,
  );
});

Deno.test("wording that reports the work is refused", () => {
  const reports: Record<string, string> = {
    "I could not reproduce the crash with my test.": "first-person",
    "I couldn't build it on aarch64.": "first-person",
    "We did not cross-check the key.": "first-person",
    "I did not test the quadratic fixes.": "first-person",
    "I tested the build and checked the output.": "first-person",
    "We verified the archive against the release.": "first-person",
    "I was unable to reproduce it.": "first-person",
    "The segfault could not be reproduced.": "not reproduced",
    "Both CVEs were not reproduced.": "not reproduced",
    "The key was not cross-checked.": "not reproduced",
    "SHA-256 e4fad0deffe151dbb4ba23226211a4c607765bebfbe02772db3644a928482777.":
      "content digest",
    "Signed by 3176 EF7D B236 7F1F CA4F 306B 1F9B 0E90 9AF3 7285.":
      "fingerprint",
    "prepareBump could not do this bump.": "internal tool",
    "The attested delivery rebuilt it.": "internal tool",
  };
  for (const [sentence, label] of Object.entries(reports)) {
    const violations = check("mere", "general", `Fix a leak\n\n${sentence}`);
    assertEquals(mentions(violations, label), true, sentence);
  }
});

Deno.test("explaining a decision is not reporting the work", () => {
  for (
    const sentence of [
      "The old code did not test the length before copying it.",
      "Add a test that fails when the lock is not released.",
      "We built the library statically because dependents link the archive.",
      "We could not keep the old API because it exposes the lock.",
      "Reverts 1234567890abcdef1234567890abcdef12345678.",
      "The check was not tested upstream, which is why it regressed.",
      "Verified builds are a goal of the project, so the hash is pinned.",
    ]
  ) {
    assertEquals(
      check("mere", "general", `Fix a leak\n\n${sentence}`),
      [],
      sentence,
    );
  }
});

Deno.test("a body that reads like a report is refused for each of its faults", () => {
  const report = `expat: upgrade to 2.11.0

expat 2.11.0 collects the fixes since 2.7.5. I could not reproduce upstream's CVE-2026-117610 with my test, and did not test the quadratic-time fixes. The source's SHA-256 matches GitHub's digest e4fad0deffe151dbb4ba23226211a4c607765bebfbe02772db3644a928482777 and prepareBump could not do this bump.`;
  const violations = check("merelinux", "recipe", report);
  assertEquals(mentions(violations, "longer than 72"), true);
  assertEquals(mentions(violations, "first-person"), true);
  assertEquals(mentions(violations, "content digest"), true);
  assertEquals(mentions(violations, "internal tool"), true);
});

Deno.test("a message that explains why, with a link, conforms in both styles", () => {
  const message = `Bump expat to 2.11.0

Pick up the security fixes released since 2.7.5. Upstream's changelog
names 29 CVEs across 2.8.0 to 2.11.0, mostly denial of service from
crafted XML (quadratic attribute handling, billion-laughs variants) and
integer overflows in the parser. 2.11.0 itself fixes CVE-2026-134703:
malformed UTF-16 containing an isolated high surrogate could reach
character data handlers, and the surrogate could swallow the character
after it, such as the "<" of a closing tag.

expat is built as a static library, so installed packages only change
when their dependents are rebuilt: dbus, fontconfig and mesa embed it.
Rebuilding those is a separate change.

The full list of fixes is in upstream's Changes file:
https://github.com/libexpat/libexpat/blob/R_2_11_0/expat/Changes`;
  assertEquals(check("merelinux", "recipe", message), []);
  assertEquals(check("merelinux", "general", message), []);
});

Deno.test("the examples in the guidance conform, and the bad example does not", () => {
  assertEquals(check("merelinux", "recipe", GOOD_RECIPE_MESSAGE), []);
  assertEquals(check("mere", "general", GOOD_GENERAL_MESSAGE), []);
  assertEquals(check("merelinux", "general", GOOD_GENERAL_MESSAGE), []);
  const violations = check("merelinux", "recipe", BAD_MESSAGE);
  assertEquals(mentions(violations, "first-person"), true);
  assertEquals(mentions(violations, "content digest"), false);
});

Deno.test("each report-voice pattern has a label and advice", () => {
  for (const item of REPORT_VOICE) {
    assertEquals(item.label.length > 0 && item.advice.length > 0, true);
    assertEquals(item.pattern.global, false, item.label);
  }
});

Deno.test("the guidance quotes the limits that are in force", () => {
  const recipe = describeStandards("merelinux", "recipe");
  assertStringIncludes(recipe, "At most 69 characters");
  assertStringIncludes(recipe, "Wrap lines at 72");
  assertStringIncludes(recipe, "<recipe>: upgrade to <version>");
  const general = describeStandards("mere", "general");
  assertStringIncludes(general, "At most 50 characters");
  assertStringIncludes(general, "Add, Cut, Fix, Bump");
  assertEquals(
    describeStandards("merelinux", "general").includes("At most 50"),
    true,
  );
});

Deno.test("COMMIT_MESSAGES.md states the same limits as the profiles", async () => {
  const text = (await Deno.readTextFile(
    new URL("./COMMIT_MESSAGES.md", import.meta.url),
  )).replace(/\s+/g, " ");
  for (
    const [profile, style] of [["merelinux", "recipe"], [
      "merelinux",
      "general",
    ], [
      "mere",
      "general",
    ]] as const
  ) {
    const rules = rulesFor(profile, style);
    assertStringIncludes(text, `${rules.maxSubjectLength} characters`);
    assertStringIncludes(text, `${rules.maxBodyLineLength} characters`);
  }
  assertStringIncludes(text, "describeStandards");
});

Deno.test("describeStandards records the standard for the chosen style", async () => {
  const { written, context } = recorder();
  await model.methods.describeStandards.execute(
    model.methods.describeStandards.arguments.parse({
      profile: "merelinux",
      paths: [".github/workflows/build.yaml"],
    }),
    context,
  );
  assertEquals(written[0].spec, "commitStandards");
  assertEquals(written[0].data.style, "general");
  assertEquals(written[0].data.maxSubjectLength, 50);
  assertStringIncludes(written[0].data.guidance as string, "At most 50");
});

Deno.test("checkCommit picks the standard from the changed paths", async () => {
  const subject = `Bump ${"x".repeat(55)}`;
  const run = (paths: string[]) =>
    runCheck(
      model.methods.checkCommit.arguments.parse({
        profile: "merelinux",
        message: subject,
        paths,
      }),
      recorder().context,
    );
  await run(["recipes/extra/expat/recipe.kdl"]);
  await assertRejects(
    () => run([".github/workflows/build.yaml"]),
    Error,
    "commit standards (merelinux, general)",
  );
});

Deno.test("composeDeliveryText refuses a refused message before any work, and only when asked to", async () => {
  const base = {
    subject: "expat: upgrade to 2.11.0",
    rationale: "I could not reproduce the crash, so that part is untested.",
    checkName: "recipe-lifecycle-evidence",
    checkDetail: "Recorded in the signed lifecycle statement.",
  };
  const { written, context } = recorder();
  await assertRejects(
    () =>
      model.methods.composeDeliveryText.execute(
        model.methods.composeDeliveryText.arguments.parse({
          ...base,
          profile: "merelinux",
          paths: ["recipes/extra/expat/recipe.kdl"],
        }),
        context,
      ),
    Error,
    "describeStandards",
  );
  assertEquals(written.length, 0);
  // Without a profile nothing is checked, as before.
  await model.methods.composeDeliveryText.execute(
    model.methods.composeDeliveryText.arguments.parse(base),
    context,
  );
  assertEquals(written.length, 1);
  // A message that explains why is composed.
  await model.methods.composeDeliveryText.execute(
    model.methods.composeDeliveryText.arguments.parse({
      ...base,
      rationale:
        "Pick up the fix for CVE-2026-0001, a heap overflow when\nparsing crafted headers.",
      profile: "merelinux",
      paths: ["recipes/extra/expat/recipe.kdl"],
    }),
    context,
  );
  assertEquals(written.length, 2);
});

Deno.test("composeDeliveryText does not judge issue references it cannot know about", async () => {
  const { written, context } = recorder();
  await model.methods.composeDeliveryText.execute(
    model.methods.composeDeliveryText.arguments.parse({
      subject: "Add a package",
      rationale: "Fixes #42",
      checkName: "validation",
      checkDetail: "Covered.",
      profile: "merelinux",
      paths: ["recipes/x/recipe.kdl"],
    }),
    context,
  );
  assertEquals(written.length, 1);
  assertEquals(written[0].data.commitMessage, "Add a package\n\nFixes #42");
});

Deno.test("checkMessage applies the message rules and leaves issue rules to checkCommit", () => {
  const rules = rulesFor("merelinux", "recipe");
  assertEquals(checkMessage("Add a package\n\nFixes #42", rules), []);
  assertEquals(
    mentions(
      checkCommit({ message: "Add a package\n\nFixes #42" }, rules),
      "closing reference",
    ),
    true,
  );
  assertEquals(
    mentions(
      checkMessage("Add a package\n\nAll tests pass.", rules),
      "tests pass",
    ),
    true,
  );
});
