import { z } from "npm:zod@4.1.12";

const repository = "jhuntwork/merelinux";
const argsSchema = z.object({
  pullRequest: z.number().int().min(1).max(9999999999),
  head: z.string().regex(/^[0-9a-f]{40}$/),
});
type Context = {
  globalArgs: {
    repository: string;
    expectedActor: string;
    authMode: string;
    baseBranch: string;
  };
  signal?: AbortSignal;
  logger: { info(message: string, fields: Record<string, unknown>): void };
  writeResource(spec: string, name: string, value: unknown): Promise<unknown>;
};

async function gh(args: string[], ctx: Context): Promise<string> {
  const timeout = AbortSignal.timeout(30_000);
  // swamp-quality-ignore deno-command
  const result = await new Deno.Command("gh", {
    args,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    signal: ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout,
    env: { GH_PROMPT_DISABLED: "1", GH_HOST: "github.com" },
  }).output();
  if (!result.success) {
    throw new Error(
      `GitHub evidence notification failed: ${
        new TextDecoder().decode(result.stderr).slice(-2000).trim()
      }`,
    );
  }
  return new TextDecoder().decode(result.stdout);
}

/** Build the notifier with a fixed GitHub transport, replaceable by tests. */
export function createNotifyExtension(invoke: typeof gh = gh) {
  return {
    type: "@jeremy/github-pr",
    resources: {
      evidenceNotification: {
        description:
          "Evidence-published notification accepted for a current Mere Linux PR head",
        schema: argsSchema,
        lifetime: "7d",
        garbageCollection: 5,
      },
    },
    methods: [{
      notifyRecipeEvidence: {
        description:
          "Dispatch verification for this exact still-open Mere Linux PR head after evidence publication",
        arguments: argsSchema,
        execute: async (
          { pullRequest, head }: z.infer<typeof argsSchema>,
          ctx: Context,
        ) => {
          if (
            ctx.globalArgs.repository !== repository ||
            ctx.globalArgs.baseBranch !== "main" ||
            ctx.globalArgs.authMode !== "gh"
          ) {
            throw new Error(
              "Recipe evidence notification requires the Mere Linux main gh-mode binding",
            );
          }
          const actor = (await invoke([
            "api",
            "--hostname",
            "github.com",
            "user",
            "--jq",
            ".login",
          ], ctx)).trim();
          if (!actor || actor !== ctx.globalArgs.expectedActor) {
            throw new Error(
              "GitHub actor does not match the configured binding",
            );
          }
          const pr = z.object({
            state: z.literal("open"),
            head: z.object({ sha: argsSchema.shape.head }),
            base: z.object({
              ref: z.literal("main"),
              repo: z.object({ full_name: z.literal(repository) }),
            }),
          }).parse(
            JSON.parse(
              await invoke([
                "api",
                "--hostname",
                "github.com",
                `repos/${repository}/pulls/${pullRequest}`,
              ], ctx),
            ),
          );
          if (pr.head.sha !== head) {
            throw new Error(
              "PR head changed; refusing to notify for stale evidence",
            );
          }
          ctx.logger.info("Notifying GitHub about evidence for PR {number}", {
            number: pullRequest,
            head,
          });
          await invoke([
            "api",
            "--hostname",
            "github.com",
            "--method",
            "POST",
            `repos/${repository}/dispatches`,
            "-f",
            "event_type=recipe-evidence-published",
            "-f",
            `client_payload[pull_request]=${pullRequest}`,
            "-f",
            `client_payload[head]=${head}`,
          ], ctx);
          ctx.logger.info(
            "GitHub accepted verification notification for PR {number}",
            { number: pullRequest },
          );
          return {
            dataHandles: [
              await ctx.writeResource(
                "evidenceNotification",
                "evidence-notification",
                { pullRequest, head },
              ),
            ],
          };
        },
      },
    }],
  };
}

/** Extend the Mere Linux PR binding with the evidence-published notification. */
export const extension = createNotifyExtension();
