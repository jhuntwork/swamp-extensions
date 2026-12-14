import { assertEquals } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.12";

interface RecipeWorkflow {
  inputs: { properties: { recipePath: { pattern: string } } };
  jobs: {
    name: string;
    steps: { name: string; task: { inputs?: Record<string, string> } }[];
  }[];
}

async function recipeWorkflow(): Promise<RecipeWorkflow> {
  return parse(
    await Deno.readTextFile(
      new URL("./merelinux-change.yaml", import.meta.url),
    ),
  ) as RecipeWorkflow;
}

Deno.test("merelinux-change accepts recipe paths, not escaped dots or other files", async () => {
  const workflow = await recipeWorkflow();
  const pattern = new RegExp(workflow.inputs.properties.recipePath.pattern);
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

Deno.test("merelinux-change passes the checkout and recipe identifier separately", async () => {
  const workflow = await recipeWorkflow();
  const job = workflow.jobs.find((job) => job.name === "validate-and-deliver")!;
  const recipe =
    '${{ inputs.recipePath.split("/")[1] + "/" + inputs.recipePath.split("/")[2] }}';
  const expected: Record<string, Record<string, string>> = {
    "validate-recipe": { recipe, checkoutPath: "${{ inputs.worktreePath }}" },
    "build-recipe": {
      recipe,
      checkoutPath: "${{ inputs.worktreePath }}",
      timeoutMinutes: "${{ inputs.buildTimeoutMinutes }}",
    },
  };
  for (const [name, inputs] of Object.entries(expected)) {
    const step = job.steps.find((step) => step.name === name)!;
    assertEquals(step.task.inputs, inputs, name);
  }
});

for (const filename of ["recipe-bump.yaml", "merelinux-change.yaml"]) {
  Deno.test(`${filename} tests this run's single imported build before delivery`, async () => {
    const workflow = parse(
      await Deno.readTextFile(new URL(`./${filename}`, import.meta.url)),
    ) as {
      inputs: { required: string[] };
      jobs: {
        steps: {
          name: string;
          dependsOn?: { step: string }[];
          task: {
            methodName?: string;
            workflowIdOrName?: string;
            inputs: Record<string, string>;
          };
        }[];
      }[];
    };
    const steps = workflow.jobs.flatMap((job) => job.steps);
    assertEquals(
      steps.filter((step) => step.task.methodName === "build").length,
      1,
    );
    assertEquals(workflow.inputs.required.includes("smokeArgv"), false);
    const smoke = steps.find((step) =>
      step.name === "smoke-installed-packages"
    )!;
    assertEquals(
      smoke.task.workflowIdOrName,
      "@jeremy/mere-dev/recipe-installed-smoke",
    );
    assertEquals(smoke.dependsOn?.[0].step, "import-outputs");
    assertEquals(
      smoke.task.inputs.build.includes('specName == "build-result"'),
      true,
    );
    assertEquals(smoke.task.inputs.build.includes("tags.workflowRunId"), true);
    assertEquals(
      smoke.task.inputs.dependenciesPath,
      "${{ inputs.smokeDependenciesPath }}",
    );
    const delivery = steps.findIndex((step) => step.name === "deliver-change");
    assertEquals(delivery > steps.indexOf(smoke), true);
  });
}

const WORKFLOWS = [
  "merelinux-change.yaml",
  "recipe-bump.yaml",
  "recipe-rebuild.yaml",
];

// validate and build take recipe as <category>/<name> plus checkoutPath; a
// path-shaped recipe fails argument validation before mere runs.
for (const workflow of WORKFLOWS) {
  Deno.test(`${workflow} passes validate and build a checkoutPath`, async () => {
    const text = await Deno.readTextFile(
      new URL(`./${workflow}`, import.meta.url),
    );
    for (const method of ["validate", "build"]) {
      const at = text.indexOf(`methodName: ${method}\n`);
      if (at < 0) continue;
      const next = text.indexOf("\n      - name:", at);
      const block = text.slice(at, next < 0 ? undefined : next);
      assertEquals(
        block.includes("checkoutPath:"),
        true,
        `${method} in ${workflow}`,
      );
      assertEquals(
        block.includes('inputs.worktreePath + "/"'),
        false,
        `${method} in ${workflow}`,
      );
    }
  });
}

for (const workflow of WORKFLOWS) {
  Deno.test(`${workflow} passes structured rationale and keeps evidence separate`, async () => {
    const text = await Deno.readTextFile(
      new URL(`./${workflow}`, import.meta.url),
    );
    const delivery = text.slice(
      text.indexOf('workflowIdOrName: "@jeremy/mere-delivery/deliver-change"'),
    );
    assertEquals(delivery.includes("title:"), true);
    assertEquals(delivery.includes("rationale:"), true);
    assertEquals(delivery.includes("checkDetail:"), true);
    assertEquals(delivery.includes("commitMessage:"), false);
    assertEquals(delivery.includes("body:"), false);
    assertEquals(delivery.includes("maintainerContext:"), false);
    assertEquals(delivery.includes("descriptionPolicy:"), false);
  });
}

interface LifecycleStep {
  name: string;
  allowFailure?: boolean;
  dependsOn?: {
    step?: string;
    job?: string;
    condition: { type: string; conditions?: { type: string }[] };
  }[];
  task: {
    methodName?: string;
    inputs?: Record<string, unknown>;
  };
}

interface LifecycleWorkflow {
  inputs: { properties: Record<string, { default?: unknown }> };
  jobs: {
    name: string;
    dependsOn?: { job: string; condition: { type: string } }[];
    steps: LifecycleStep[];
  }[];
}

async function lifecycleWorkflow(file: string): Promise<LifecycleWorkflow> {
  return parse(
    await Deno.readTextFile(new URL(`./${file}`, import.meta.url)),
  ) as LifecycleWorkflow;
}

Deno.test("recipe-bump gives each run its own repository, of only its own packages", async () => {
  const workflow = await lifecycleWorkflow("recipe-bump.yaml");
  assertEquals(workflow.inputs.properties.repository.default, "");
  const steps = workflow.jobs.flatMap((job) => job.steps);
  const named = (name: string) => steps.find((step) => step.name === name)!;
  const importing = named("import-outputs").task.inputs!;
  assertEquals(importing.repository, "${{ inputs.repository }}");
  assertEquals(importing.runId, "${{ run.id }}");
  assertEquals(
    String(importing.archives).includes("attributes.outputs.map(o, o.path)"),
    true,
  );
  const smoke = named("smoke-installed-packages").task.inputs!;
  assertEquals(
    String(smoke.repository).includes('specName == "import-result"'),
    true,
  );
  assertEquals(String(smoke.repository).includes("tags.workflowRunId"), true);
});

Deno.test("recipe-bump removes a build's state once it is tested, and the worktree once delivered", async () => {
  const workflow = await lifecycleWorkflow("recipe-bump.yaml");
  const steps = workflow.jobs.flatMap((job) => job.steps);
  const discard = steps.find((step) => step.name === "discard-build")!;
  assertEquals(discard.task.methodName, "discardBuild");
  assertEquals(discard.allowFailure, true);
  assertEquals(discard.dependsOn!.length, 1);
  assertEquals(discard.dependsOn![0].step, "smoke-installed-packages");
  // It runs after a failed test as well, but not after a failed build, whose
  // workspace is kept for diagnosis.
  assertEquals(
    discard.dependsOn![0].condition.conditions!.map((c) => c.type),
    ["succeeded", "failed"],
  );
  const inputs = discard.task.inputs!;
  for (const key of ["name", "version", "release"]) {
    assertEquals(
      String(inputs[key]).includes('specName == "build-result"'),
      true,
    );
  }
  assertEquals(
    String(inputs.repository).includes('specName == "import-result"'),
    true,
  );

  const cleanup = workflow.jobs.find((job) => job.name === "cleanup")!;
  assertEquals(cleanup.dependsOn, [
    { job: "deliver", condition: { type: "succeeded" } },
  ]);
  assertEquals(cleanup.steps.length, 1);
  assertEquals(cleanup.steps[0].task.methodName, "cleanWorktree");
  assertEquals(cleanup.steps[0].allowFailure, true);
});

Deno.test("recipe-gc only reports unless told to apply", async () => {
  const workflow = await lifecycleWorkflow("recipe-gc.yaml");
  assertEquals(workflow.inputs.properties.apply.default, false);
  assertEquals(workflow.inputs.properties.cleanStore.default, false);
  const steps = workflow.jobs.flatMap((job) => job.steps);
  const gcs = steps.filter((step) => step.task.methodName === "gc");
  assertEquals(gcs.map((step) => step.name), [
    "worktrees-and-downloads",
    "mere-root",
  ]);
  for (const step of gcs) {
    assertEquals(step.task.inputs!.apply, "${{ inputs.apply }}");
  }
});
