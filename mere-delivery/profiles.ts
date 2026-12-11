import type { CommitRules, CommitStyle } from "./commit_policy.ts";

/**
 * The commit and branch standards for each repository, as plain data. Change a
 * rule here, bump the extension version, and every delivery that names the
 * profile follows the new rule.
 *
 * A profile holds the rules for its default style and the changes that turn
 * them into the rules of its other styles. A change that only touches recipes
 * keeps the recipe rules, whose values were set from that repository's own
 * history. Everything else follows the general standard for commit messages.
 */
export const PROFILE_NAMES = ["mere", "merelinux"] as const;
export type ProfileName = typeof PROFILE_NAMES[number];

export interface Profile extends CommitRules {
  description: string;
  /**
   * The formatting a pull request body may use. Markdown keeps rationale and
   * trade-offs readable; the delivery boundary does not impose a prose shape.
   */
  descriptionStyle: "paragraph" | "markdown";
  /** The standard that applies when a caller does not say what kind of change this is. */
  defaultStyle: CommitStyle;
  /**
   * A change whose every path is under this prefix is a recipe change. Empty
   * when the repository has no recipes.
   */
  recipePathPrefix: string;
  /** What differs for the styles other than `defaultStyle`. */
  styles: Partial<Record<CommitStyle, Partial<CommitRules>>>;
}

/** The general standard: a short imperative subject and a wrapped body that explains why. */
const GENERAL: CommitRules = {
  maxSubjectLength: 50,
  subjectPattern: "",
  allowBody: true,
  noBodyPattern: "",
  forbidTrailers: true,
  forbidStatusClaims: true,
  forbidConventionalPrefix: true,
  branchPattern: "",
  maxBodyLineLength: 72,
  requireImperativeSubject: true,
  forbidReportVoice: true,
};

export const PROFILES: Record<ProfileName, Profile> = {
  mere: {
    ...GENERAL,
    description:
      "The Mere package manager. Commit bodies may use natural Markdown to explain why a change is needed without repeating what the subject and diff already show.",
    descriptionStyle: "markdown",
    branchPattern: "^[a-z0-9][a-z0-9-]*$",
    defaultStyle: "general",
    recipePathPrefix: "",
    styles: {},
  },
  merelinux: {
    ...GENERAL,
    description:
      "MereLinux recipes. Bumps and upgrades carry the upstream rationale in the commit body, which becomes the pull-request body; changes outside recipes follow the general standard.",
    descriptionStyle: "markdown",
    // The recipe standard, which is the default for this repository.
    maxSubjectLength: 69,
    requireImperativeSubject: false,
    branchPattern: "^[a-z0-9][a-z0-9._-]*$",
    defaultStyle: "recipe",
    recipePathPrefix: "recipes/",
    styles: {
      general: { maxSubjectLength: 50, requireImperativeSubject: true },
    },
  },
};

/** The rules of one style of one profile. */
export function rulesFor(
  profile: ProfileName,
  style: CommitStyle = PROFILES[profile].defaultStyle,
): CommitRules {
  const found = PROFILES[profile];
  if (style === found.defaultStyle) return found;
  const overrides = found.styles[style];
  if (!overrides) {
    throw new Error(`the ${profile} profile has no ${style} standard`);
  }
  return { ...found, ...overrides };
}

/**
 * Which style applies to a change. An explicit style wins. Otherwise the
 * changed paths decide: a change that only touches recipes is a recipe change
 * and anything else is general. With neither, the profile's default applies.
 */
export function styleFor(
  profile: ProfileName,
  choice: { style?: CommitStyle; paths?: readonly string[] } = {},
): CommitStyle {
  const found = PROFILES[profile];
  const style = choice.style ?? pathsStyle(found, choice.paths) ??
    found.defaultStyle;
  if (style !== found.defaultStyle && !found.styles[style]) {
    throw new Error(`the ${profile} profile has no ${style} standard`);
  }
  return style;
}

function pathsStyle(
  profile: Profile,
  paths: readonly string[] | undefined,
): CommitStyle | undefined {
  if (!paths || paths.length === 0) return undefined;
  const recipes = profile.recipePathPrefix !== "" &&
    paths.every((path) =>
      path.startsWith(profile.recipePathPrefix) &&
      !path.split("/").includes("..")
    );
  return recipes ? "recipe" : "general";
}
