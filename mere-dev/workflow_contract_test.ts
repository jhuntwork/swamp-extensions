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

for (const filename of ["merelinux-change.yaml"]) {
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

Deno.test("merelinux-change gives each run its own repository and removes the build once it is tested", async () => {
  const workflow = await lifecycleWorkflow("merelinux-change.yaml");
  const steps = workflow.jobs.flatMap((job) => job.steps);
  const imported = steps.find((step) => step.name === "import-outputs")!;
  assertEquals(imported.task.inputs?.runId, "${{ run.id }}");
  assertEquals(
    String(imported.task.inputs?.archives).includes("outputs.map(o, o.path)"),
    true,
  );
  const smoke = steps.find((step) => step.name === "smoke-installed-packages")!;
  assertEquals(
    String(smoke.task.inputs?.repository).includes(
      'specName == "import-result"',
    ),
    true,
  );
  const discard = steps.find((step) => step.name === "discard-build")!;
  assertEquals(discard.task.methodName, "discardBuild");
  assertEquals(discard.allowFailure, true);
  assertEquals(discard.dependsOn?.[0].step, "smoke-installed-packages");
  assertEquals(
    String(discard.task.inputs?.repository).includes(
      'specName == "import-result"',
    ),
    true,
  );
});
