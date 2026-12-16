import { assertEquals } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.12";

const WORKFLOWS = [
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
