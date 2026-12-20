import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.12";
import { changes, parseStatus, reference, smokePackages } from "./evidence.ts";

type Step = {
  name: string;
  dependsOn?: { step: string }[];
  task: {
    methodName?: string;
    workflowIdOrName?: string;
    inputs?: Record<string, unknown>;
  };
};
async function steps(file: string): Promise<Step[]> {
  const workflow = parse(
    await Deno.readTextFile(new URL(file, import.meta.url)),
  ) as { jobs: { steps: Step[] }[] };
  return workflow.jobs.flatMap((job) => job.steps);
}

Deno.test("canonical evidence references reject injected ref components", () => {
  const tree = "1".repeat(40);
  assertEquals(
    reference(tree, "core/patch"),
    `refs/attestations/${tree}/core/patch/x86_64`,
  );
  assertThrows(() => reference("HEAD", "core/patch"));
  assertThrows(() => reference(tree, "core/../patch"));
});

Deno.test("delivery calls one build lifecycle, then proof publication, then delivery", async () => {
  const route = await steps("./recipe-attested-delivery.yaml");
  assertEquals(
    route.filter((step) =>
      step.task.workflowIdOrName ===
        "@jeremy/mere-dev/recipe-candidate-validation"
    ).map((step) => step.name),
    ["validate-once"],
  );
  assertEquals(route.some((step) => step.task.methodName === "build"), false);
  const proof = route.find((step) => step.name === "publish-proof")!;
  assertEquals(proof.dependsOn?.[0].step, "validate-once");
  assertEquals(
    proof.task.inputs?.bundle,
    '${{ steps["validate-once"].outputs.statement.bundlePath }}',
  );
  assertEquals(
    route.find((step) => step.name === "check-head")?.dependsOn?.[0].step,
    "publish-proof",
  );
  assertEquals(
    route.find((step) => step.name === "deliver")?.dependsOn?.[0].step,
    "check-head",
  );
});

Deno.test("retry workflow only stages, pushes and reports existing evidence", async () => {
  const route = await steps("./recipe-evidence-publish.yaml");
  assertEquals(route.map((step) => step.task.methodName), [
    "fetch",
    "stageEvidenceTransport",
    "commit",
    "push",
    "confirmEvidencePublished",
    "notifyRecipeEvidence",
  ]);
  assertEquals(
    route.find((step) => step.name === "notify")?.dependsOn?.map((dependency) =>
      dependency.step
    ),
    ["confirm-ref"],
  );
});

Deno.test("the message is checked against the recipe standard before anything is committed or built", async () => {
  const route = await steps("./recipe-attested-delivery.yaml");
  const compose = route.find((step) => step.name === "compose")!;
  assertEquals(compose.task.methodName, "composeDeliveryText");
  assertEquals(compose.task.inputs?.profile, "merelinux");
  assertEquals(compose.task.inputs?.paths, "${{ inputs.allowedPaths }}");
  for (const name of ["commit-local", "validate-once"]) {
    const step = route.find((candidate) => candidate.name === name)!;
    assertEquals(step.dependsOn?.some((d) => d.step === "compose"), true, name);
  }
});

Deno.test("the title and rationale inputs describe the standard", async () => {
  const workflow = parse(
    await Deno.readTextFile(
      new URL("./recipe-attested-delivery.yaml", import.meta.url),
    ),
  ) as {
    inputs: { properties: Record<string, { description?: string }> };
  };
  const { title, rationale } = workflow.inputs.properties;
  assertEquals(title.description?.includes("describeStandards"), true);
  assertEquals(title.description?.includes("69"), true);
  assertEquals(rationale.description?.includes("72"), true);
  assertEquals(rationale.description?.includes("signed evidence"), true);
});

type BumpJob = {
  name: string;
  dependsOn?: { job: string; condition: { type: string } }[];
  steps: (Step & { allowFailure?: boolean })[];
};

async function bump() {
  return parse(
    await Deno.readTextFile(new URL("./recipe-bump.yaml", import.meta.url)),
  ) as {
    name: string;
    inputs: {
      required: string[];
      properties: Record<string, { default?: unknown }>;
    };
    jobs: BumpJob[];
  };
}

Deno.test("recipe-bump builds nothing itself and hands the committed edit to the attested delivery", async () => {
  const workflow = await bump();
  assertEquals(workflow.name, "@jeremy/mere-evidence-delivery/recipe-bump");
  const all = workflow.jobs.flatMap((job) => job.steps);
  for (
    const method of ["validate", "build", "importOutputs", "discardBuild"]
  ) {
    assertEquals(
      all.some((step) => step.task.methodName === method),
      false,
      method,
    );
  }
  assertEquals(
    all.filter((step) => step.task.workflowIdOrName !== undefined).map((step) =>
      step.task.workflowIdOrName
    ),
    ["@jeremy/mere-evidence-delivery/recipe-attested-delivery"],
  );
  const delivery = all.find((step) => step.name === "attested-delivery")!;
  const inputs = delivery.task.inputs!;
  for (
    const key of [
      "checkoutPath",
      "recipe",
      "branch",
      "baseSha",
      "allowedPaths",
      "title",
      "rationale",
      "mereBinaryPath",
      "cosignBinary",
      "signerBinding",
    ]
  ) {
    assertEquals(typeof inputs[key], "string", key);
  }
  // The text and the scope come from what the bump recorded.
  assertEquals(String(inputs.title).includes('"summary-"'), true);
  assertEquals(String(inputs.rationale).includes('"summary-"'), true);
  assertEquals(String(inputs.baseSha).includes('"change-"'), true);
  assertEquals(
    workflow.inputs.required.sort(),
    ["cosignBinary", "mereBinaryPath", "recipe"],
  );
});

Deno.test("recipe-bump writes the pull request text before the build, and removes the worktree after delivery", async () => {
  const workflow = await bump();
  const order = workflow.jobs.map((job) => job.name);
  assertEquals(order, ["prepare", "edit", "review", "deliver", "cleanup"]);
  const review = workflow.jobs.find((job) => job.name === "review")!;
  const summarize = review.steps.find((step) => step.name === "summarize")!;
  assertEquals(summarize.task.inputs?.devBinding, "");
  const dependsOn = (job: string) =>
    workflow.jobs.find((candidate) => candidate.name === job)!.dependsOn!.map((
      dependency,
    ) => [dependency.job, dependency.condition.type]);
  assertEquals(dependsOn("review"), [["edit", "succeeded"]]);
  assertEquals(dependsOn("deliver"), [["review", "succeeded"]]);
  assertEquals(dependsOn("cleanup"), [["deliver", "succeeded"]]);
  const cleanup = workflow.jobs.find((job) => job.name === "cleanup")!;
  assertEquals(cleanup.steps[0].task.methodName, "cleanWorktree");
  assertEquals(cleanup.steps[0].allowFailure, true);
});

Deno.test("recipe-bump checks every binding it needs before it downloads anything", async () => {
  const workflow = await bump();
  const prepare = workflow.jobs[0].steps;
  assertEquals(prepare.map((step) => step.name), [
    "check-bindings",
    "scan",
    "plan",
  ]);
  const text = await Deno.readTextFile(
    new URL("./recipe-bump.yaml", import.meta.url),
  );
  for (
    const type of [
      "@jeremy/mere-dev/recipes",
      "@jeremy/mere-dev/source",
      "@jeremy/github-pr",
      "@dataverket/cosign/signer",
    ]
  ) {
    assertEquals(text.includes(`type: "${type}"`), true, type);
  }
});

type ChangeWorkflow = {
  name: string;
  inputs: {
    required: string[];
    properties: Record<
      string,
      { pattern?: string; default?: unknown; maxLength?: number }
    >;
  };
  jobs: {
    name: string;
    dependsOn?: { job: string; condition: { type: string } }[];
    steps: Step[];
  }[];
};

async function change() {
  return parse(
    await Deno.readTextFile(
      new URL("./merelinux-change.yaml", import.meta.url),
    ),
  ) as ChangeWorkflow;
}

Deno.test("merelinux-change accepts recipe paths, not escaped dots or other files", async () => {
  const workflow = await change();
  const pattern = new RegExp(workflow.inputs.properties.recipePath.pattern!);
  for (
    const path of [
      "recipes/desktop/gmpopenh264/recipe.kdl",
      "recipes/core/zlib-ng/recipe.kdl",
    ]
  ) {
    assertEquals(pattern.test(path), true, path);
  }
  for (
    const path of [
      "recipes/desktop/gmpopenh264/recipeXkdl",
      "recipes/desktop/gmpopenh264/recipe\\.kdl",
      "recipes/desktop/gmpopenh264/recipe.kdl.bak",
      "recipes/desktop/gmpopenh264/nested/recipe.kdl",
      "desktop/gmpopenh264",
    ]
  ) {
    assertEquals(pattern.test(path), false, path);
  }
});

Deno.test("merelinux-change takes the inputs the attested delivery validates", async () => {
  const { inputs } = await change();
  const delivery = parse(
    await Deno.readTextFile(
      new URL("./recipe-attested-delivery.yaml", import.meta.url),
    ),
  ) as ChangeWorkflow;
  for (const key of ["branch", "baseSha"]) {
    assertEquals(
      inputs.properties[key].pattern,
      delivery.inputs.properties[key].pattern,
      key,
    );
  }
  assertEquals(inputs.properties.title.maxLength, 69);
  assertEquals(inputs.required.includes("mereBinaryPath"), true);
  assertEquals(inputs.required.includes("cosignBinary"), true);
  assertEquals(
    inputs.properties.signerBinding.default,
    "merelinux-lifecycle-signer",
  );
  assertEquals(inputs.properties.prModel.default, "merelinux-pr");
});

Deno.test("merelinux-change builds nothing itself and hands the approved edit to the attested delivery", async () => {
  const workflow = await change();
  assertEquals(workflow.name, "@jeremy/merelinux-change");
  assertEquals(workflow.jobs.map((job) => job.name), [
    "prepare",
    "implementation-review",
    "deliver",
  ]);
  const all = workflow.jobs.flatMap((job) => job.steps);
  for (
    const method of [
      "validate",
      "build",
      "importOutputs",
      "discardBuild",
      "commit",
      "push",
    ]
  ) {
    assertEquals(
      all.some((step) => step.task.methodName === method),
      false,
      method,
    );
  }
  assertEquals(
    all.filter((step) => step.task.workflowIdOrName !== undefined).map((step) =>
      step.task.workflowIdOrName
    ),
    ["@jeremy/mere-evidence-delivery/recipe-attested-delivery"],
  );
  const inputs = all.find((step) => step.name === "attested-delivery")!.task
    .inputs!;
  assertEquals(inputs.checkoutPath, "${{ inputs.worktreePath }}");
  assertEquals(
    inputs.recipe,
    '${{ inputs.recipePath.split("/")[1] + "/" + inputs.recipePath.split("/")[2] }}',
  );
  for (
    const key of [
      "branch",
      "baseSha",
      "allowedPaths",
      "title",
      "rationale",
      "mereBinaryPath",
      "cosignBinary",
      "signerBinding",
      "buildTimeoutMinutes",
      "buildIdleMinutes",
      "noCache",
    ]
  ) {
    assertEquals(inputs[key], `\${{ inputs.${key} }}`, key);
  }
  assertEquals(inputs.prBinding, "${{ inputs.prModel }}");
  const dependsOn = (job: string) =>
    workflow.jobs.find((candidate) => candidate.name === job)!.dependsOn!.map((
      dependency,
    ) => [dependency.job, dependency.condition.type]);
  assertEquals(dependsOn("implementation-review"), [["prepare", "succeeded"]]);
  assertEquals(dependsOn("deliver"), [["implementation-review", "succeeded"]]);
});

Deno.test("parseStatus returns one entry per path, including spaces and both sides of a rename", () => {
  assertEquals(
    parseStatus(
      "?? recipes/core/x/recipe.kdl\0 M recipes/core/y/a file.txt\0R  new.kdl\0old.kdl\0",
    ),
    {
      entries: [
        { status: "??", path: "recipes/core/x/recipe.kdl" },
        { status: " M", path: "recipes/core/y/a file.txt" },
        { status: "R ", path: "new.kdl" },
        { status: "R ", path: "old.kdl" },
      ],
    },
  );
  assertEquals(parseStatus(""), { entries: [] });
  assertThrows(() => parseStatus("?? unterminated"));
  assertThrows(() => parseStatus("R  new.kdl\0"));
});

Deno.test("changes lists the files of an untracked directory, not the directory", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const git = async (...args: string[]) => {
      // swamp-quality-ignore deno-command: test fixture repository, fixed argv
      const result = await new Deno.Command("git", {
        args: ["-C", dir, ...args],
        stdout: "null",
        stderr: "piped",
      }).output();
      if (!result.success) {
        throw new Error(new TextDecoder().decode(result.stderr));
      }
    };
    await git("init", "--quiet");
    await Deno.mkdir(`${dir}/recipes/core/new`, { recursive: true });
    await Deno.writeTextFile(`${dir}/recipes/core/new/recipe.kdl`, "recipe {}");
    await Deno.writeTextFile(`${dir}/recipes/core/new/extra.patch`, "x");
    const logger = { info() {} };
    const result = await changes(dir, { logger } as never);
    assertEquals(result.entries.map((entry) => entry.path).sort(), [
      "recipes/core/new/extra.patch",
      "recipes/core/new/recipe.kdl",
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the scope check reads every changed file, not the collapsed git status", async () => {
  const text = await Deno.readTextFile(
    new URL("./recipe-attested-delivery.yaml", import.meta.url),
  );
  const route = await steps("./recipe-attested-delivery.yaml");
  const inspect = route.find((step) => step.name === "inspect-changes")!;
  assertEquals(inspect.task.methodName, "inspectChanges");
  const assertScope = route.find((step) => step.name === "assert-scope")!;
  assertEquals(
    assertScope.dependsOn?.some((d) => d.step === "inspect-changes"),
    true,
  );
  assertEquals(text.includes('"changed-paths").attributes.entries.all'), true);
  assertEquals(text.includes('"status").attributes.entries'), false);
});

Deno.test("a smoke declaration names the packages it checks, in either form", () => {
  assertEquals(
    smokePackages({
      tools: ["busybox"],
      checks: [
        { package: "pcre2", argv: ["/usr/bin/pcre2grep"], timeoutSeconds: 10 },
        { package: "pcre2-dev", argv: ["/bin/sh"], timeoutSeconds: 10 },
      ],
    }),
    new Set(["pcre2", "pcre2-dev"]),
  );
  assertEquals(
    smokePackages({
      package: "htop",
      argv: ["/usr/bin/htop"],
      timeoutSeconds: 1,
    }),
    new Set(["htop"]),
  );
  for (
    const bad of [[], { checks: [] }, { checks: [{}] }, { package: "Bad" }]
  ) {
    assertThrows(() => smokePackages(bad));
  }
});
