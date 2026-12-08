import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.12";
import { reference } from "./evidence.ts";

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
