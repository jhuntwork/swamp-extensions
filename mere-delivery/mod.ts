// deno-lint-ignore-file no-import-prefix
import { z } from "npm:zod@4.4.3";
import {
  checkCommit,
  checkMessage,
  composeDeliveryText,
  IssueActionSchema,
  parseRawCommit,
  preparePullRequestBody,
} from "./commit_policy.ts";
import { PROFILE_NAMES, PROFILES, rulesFor, styleFor } from "./profiles.ts";
import { describeStandards } from "./standards.ts";

const StyleSchema = z.enum(["general", "recipe"]);
const styleArg = StyleSchema.optional().describe(
  "Which standard applies: 'recipe' for a change that only touches recipes, 'general' for anything else. Omit it to decide from paths, or use the profile's default.",
);
const pathsArg = z.array(z.string()).optional().describe(
  "The paths the change touches. When every path is under the profile's recipe prefix the recipe standard applies; otherwise the general standard does.",
);

const CheckCommitArgs = z.object({
  profile: z.enum(PROFILE_NAMES).describe(
    "Which repository's commit and branch standards apply; see profiles.ts.",
  ),
  message: z.string().default("").describe(
    "The commit message to check; or give rawCommit.",
  ),
  rawCommit: z.string().default("").describe(
    "`git log -1 --format='%an <%ae>%n%B'` output, to check a commit that exists.",
  ),
  title: z.string().optional().describe(
    "The PR title; must equal the subject.",
  ),
  branch: z.string().optional(),
  expectedSubject: z.string().optional(),
  expectedAuthorEmail: z.string().default(""),
  issue: z.number().int().min(0).default(0).describe(
    "Associated issue number, or 0 for none; when set, prBody must reference it.",
  ),
  issueAction: IssueActionSchema.default("reference").describe(
    "Whether the prepared pull request references the issue or closes it with Fixes #N.",
  ),
  prBody: z.string().optional(),
  style: styleArg,
  paths: pathsArg,
});

const PullRequestBodyArgs = z.object({
  body: z.string().default("").describe(
    "Optional compatibility input; when commitMessage is supplied it must match the derived commit body.",
  ),
  commitMessage: z.string().min(1).describe(
    "The commit message whose body becomes the pull request body.",
  ),
  issue: z.number().int().min(0).default(0),
  issueAction: IssueActionSchema.default("reference"),
});
const DeliveryTextArgs = z.object({
  subject: z.string().min(1).describe(
    "The durable commit subject and pull-request title. For a recipe change write '<recipe>: upgrade to <version>' or similar, at most 69 characters. For any other change write a capitalised command such as 'Fix ...' or 'Bump ...', at most 50 characters.",
  ),
  rationale: z.string().default("").describe(
    "The commit body, which is also the pull-request body: why the change is made and the choices behind it, with links to upstream release notes or advisories. Wrap lines at 72 characters; Markdown is welcome. Leave out how the change was tested, results, digests, and what you tried, because the pipeline and the signed evidence record those (checkDetail carries evidence). Call describeStandards for the full standard.",
  ),
  checkName: z.string().min(1).describe("The validation evidence name."),
  checkDetail: z.string().min(1).refine(
    (value) => !/[\r\n]/.test(value),
    "checkDetail must be one line",
  ).describe(
    "Validation evidence recorded with the PR check; never copied into commit or PR text.",
  ),
  profile: z.enum(PROFILE_NAMES).optional().describe(
    "When given, the composed message is checked against this profile's standard before anything is committed, so a message that would be refused fails here and not after a build.",
  ),
  style: styleArg,
  paths: pathsArg,
});
const StandardsArgs = z.object({
  profile: z.enum(PROFILE_NAMES).describe("Which repository's standard."),
  style: styleArg,
  paths: pathsArg,
});
const DeliveryTextSchema = z.object({
  subject: z.string(),
  title: z.string(),
  rationale: z.string(),
  commitMessage: z.string(),
  evidence: z.object({
    checkName: z.string(),
    checkDetail: z.string(),
  }),
  schemaVersion: z.literal(1),
});

const PullRequestBodySchema = z.object({
  body: z.string(),
  issue: z.number().int().min(0),
  issueAction: IssueActionSchema,
  schemaVersion: z.literal(1),
});

const CommitStandardsSchema = z.object({
  profile: z.enum(PROFILE_NAMES),
  style: StyleSchema,
  maxSubjectLength: z.number().int(),
  maxBodyLineLength: z.number().int(),
  guidance: z.string(),
  schemaVersion: z.literal(1),
});

const CommitCheckSchema = z.object({
  profile: z.enum(PROFILE_NAMES),
  style: StyleSchema.optional(),
  ok: z.boolean(),
  subject: z.string(),
  violations: z.array(z.string()),
  checkedExistingCommit: z.boolean(),
  descriptionStyle: z.enum(["paragraph", "markdown"]),
  issue: z.number().int().min(0).default(0),
  issueAction: IssueActionSchema.default("reference"),
  schemaVersion: z.literal(1),
});

type Context = {
  logger?: {
    info: (message: string, fields?: Record<string, unknown>) => void;
  };
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
};

/** The error for a message the standard refuses, which points at the full standard. */
function standardsError(
  profile: string,
  style: string,
  violations: string[],
): Error {
  return new Error(
    `commit standards (${profile}, ${style}): ${
      violations.join("; ")
    }. Run describeStandards for the full standard.`,
  );
}

/** Check a commit message or an existing commit against a repository profile. */
export async function runCheck(
  args: z.infer<typeof CheckCommitArgs>,
  context: Context,
) {
  let message = args.message;
  let authorEmail: string | undefined;
  let existing = false;
  if (args.rawCommit) {
    const parsed = parseRawCommit(args.rawCommit);
    if (!parsed) {
      throw new Error("rawCommit is not '<name> <<email>>' then a message");
    }
    message = parsed.message;
    authorEmail = parsed.authorEmail;
    existing = true;
  }
  context.logger?.info("Checking commit against the {profile} profile", {
    profile: args.profile,
  });
  const style = styleFor(args.profile, args);
  const violations = checkCommit(
    {
      message,
      title: args.title,
      branch: args.branch,
      authorEmail,
      issue: args.issue > 0 ? args.issue : undefined,
      issueAction: args.issueAction,
      prBody: args.prBody,
    },
    rulesFor(args.profile, style),
    {
      subject: args.expectedSubject,
      authorEmail: args.expectedAuthorEmail || undefined,
    },
  );
  const handle = await context.writeResource("commitCheck", "commit-check", {
    profile: args.profile,
    style,
    ok: violations.length === 0,
    subject: message.split("\n")[0] ?? "",
    violations,
    checkedExistingCommit: existing,
    descriptionStyle: PROFILES[args.profile].descriptionStyle,
    issue: args.issue,
    issueAction: args.issueAction,
    schemaVersion: 1,
  });
  context.logger?.info("Commit check finished: {count} violation(s)", {
    count: violations.length,
  });
  if (violations.length > 0) {
    throw standardsError(args.profile, style, violations);
  }
  return { dataHandles: [handle] };
}

/** Commit and branch standards enforced as data, one profile per repository. */
export const model = {
  type: "@jeremy/mere-delivery",
  version: "2026.12.11.1",
  description:
    "Commit and branch standards for Mere repositories, enforced as data: profiles hold the rules, the check is deterministic.",
  globalArguments: z.object({}),
  upgrades: [{
    toVersion: "2026.11.13.1",
    description:
      "Replace @jeremy/mere/policy: rules come from named repository profiles, status claims are refused, and a referenced issue must appear in the PR body.",
    upgradeAttributes: (
      old: Record<string, unknown>,
    ): Record<string, unknown> => old,
  }, {
    toVersion: "2026.11.13.2",
    description:
      "Profiles choose a PR description style, and a recorded check carries it. Global arguments unchanged.",
    upgradeAttributes: (
      old: Record<string, unknown>,
    ): Record<string, unknown> => old,
  }, {
    toVersion: "2026.11.17.1",
    description:
      "Add explicit issue actions and canonical Fixes #N pull-request references without inferring closure from an issue number.",
    upgradeAttributes: (
      old: Record<string, unknown>,
    ): Record<string, unknown> => old,
  }, {
    toVersion: "2026.11.17.2",
    description:
      "Require the pull-request body to equal the commit body and derive it automatically from the commit message while preserving explicit issue actions.",
    upgradeAttributes: (
      old: Record<string, unknown>,
    ): Record<string, unknown> => old,
  }, {
    toVersion: "2026.12.06.1",
    description:
      "Compose commit and PR text only from an explicit subject and rationale; keep validation evidence in separate fields.",
    upgradeAttributes: (
      old: Record<string, unknown>,
    ): Record<string, unknown> => old,
  }, {
    toVersion: "2026.12.11.1",
    description:
      "Commit standards come in a general and a recipe style, chosen from the changed paths. Bodies are wrapped at 72 characters and may not report how a change was tested. composeDeliveryText can check the message up front, and describeStandards explains the standard.",
    upgradeAttributes: (
      old: Record<string, unknown>,
    ): Record<string, unknown> => old,
  }],
  resources: {
    deliveryText: {
      description:
        "Commit and PR text composed from subject and rationale, with validation evidence kept in separate fields",
      schema: DeliveryTextSchema,
      lifetime: "workflow" as const,
      garbageCollection: 20,
    },
    pullRequestBody: {
      description:
        "Canonical pull-request body with the requested issue action applied",
      schema: PullRequestBodySchema,
      lifetime: "workflow" as const,
      garbageCollection: 20,
    },
    commitStandards: {
      description:
        "The commit message and pull-request description standard for a profile and style, with worked examples",
      schema: CommitStandardsSchema,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
    commitCheck: {
      description: "Result of checking a commit message against a profile",
      schema: CommitCheckSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
  },
  methods: {
    composeDeliveryText: {
      description:
        "Compose the commit subject, optional rationale and matching PR title/body; carry checkName and checkDetail separately as validation evidence.",
      arguments: DeliveryTextArgs,
      execute: async (
        args: z.infer<typeof DeliveryTextArgs>,
        ctx: Context,
      ) => {
        ctx.logger?.info("Composing delivery text from subject and rationale", {
          checkName: args.checkName,
          hasRationale: args.rationale.length > 0,
        });
        const text = composeDeliveryText(args);
        if (args.profile) {
          // Refuse a message the later check would refuse, before any work is done.
          // Only the rules that depend on the message alone apply here: the pull
          // request, branch and issue are not known yet.
          const style = styleFor(args.profile, args);
          const violations = checkMessage(
            text.commitMessage,
            rulesFor(args.profile, style),
          );
          if (violations.length > 0) {
            throw standardsError(args.profile, style, violations);
          }
        }
        const handle = await ctx.writeResource(
          "deliveryText",
          "delivery-text",
          {
            ...text,
            schemaVersion: 1,
          },
        );
        ctx.logger?.info(
          "Composed delivery text; validation evidence remains separate",
          {
            checkName: args.checkName,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    preparePullRequestBody: {
      description:
        "Derive the pull-request body from the commit message and require exact equality while applying the explicit issue action",
      arguments: PullRequestBodyArgs,
      execute: async (
        args: z.infer<typeof PullRequestBodyArgs>,
        ctx: Context,
      ) => {
        const body = preparePullRequestBody(
          args.body,
          args.issue,
          args.issueAction,
          args.commitMessage,
        );
        return {
          dataHandles: [
            await ctx.writeResource("pullRequestBody", "prepared-body", {
              body,
              issue: args.issue,
              issueAction: args.issueAction,
              schemaVersion: 1,
            }),
          ],
        };
      },
    },
    describeStandards: {
      description:
        "Describe the commit message and pull-request description standard for a profile and style: the subject, the body, what to leave out, and worked examples. Read it before writing a message.",
      kind: "read",
      arguments: StandardsArgs,
      execute: async (
        args: z.infer<typeof StandardsArgs>,
        ctx: Context,
      ) => {
        const style = styleFor(args.profile, args);
        const rules = rulesFor(args.profile, style);
        const handle = await ctx.writeResource(
          "commitStandards",
          `commit-standards-${args.profile}-${style}`,
          {
            profile: args.profile,
            style,
            maxSubjectLength: rules.maxSubjectLength,
            maxBodyLineLength: rules.maxBodyLineLength,
            guidance: describeStandards(args.profile, style),
            schemaVersion: 1,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    checkCommit: {
      description:
        "Check a commit message (before committing) or an existing commit (after) against a repository profile: subject length and pattern, body rules, exact PR-body equality, trailers, status claims, PR title equal to subject, branch name, author, and explicit issue action.",
      kind: "read",
      arguments: CheckCommitArgs,
      execute: runCheck,
    },
  },
};
