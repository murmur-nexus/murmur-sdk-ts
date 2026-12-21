import { execFileSync } from "node:child_process";

export type MurCapability = "context" | "resume" | "residue" | "roster-workdir" | "roster-context";
export type MurBinarySource = "passed by the caller" | "$PATH";

/**
 * Set to a comma-separated list of capability names (or `all`) to force
 * detection to report those capabilities present, regardless of what
 * probing or version-checking would otherwise conclude. Exists because
 * this project's model of what a given `mur` build can do has twice been
 * wrong in a direction nobody predicted — the override turns the next
 * wrong guess into an inconvenience instead of a wall with no way through.
 */
export const CAPABILITY_OVERRIDE_ENV_VAR = "MURMUR_ASSERT_CAPABILITIES";

function isCapabilityOverridden(capability: MurCapability, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[CAPABILITY_OVERRIDE_ENV_VAR];
  if (!raw) return false;
  const items = raw
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item !== "");
  return items.includes("all") || items.includes(capability);
}

interface FlagCapabilities {
  context: boolean;
  resume: boolean;
}

/**
 * Tests whether `helpText` documents `flag` as a standalone token — followed by
 * whitespace, a comma, `=`, or end-of-string — so `--resume` doesn't match inside
 * `--resume-mode` (false positive) and a genuine `--resume` occurrence isn't missed
 * because a similarly-prefixed flag also appears in the text (false negative).
 */
function helpListsFlag(helpText: string, flag: string): boolean {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`${escaped}(?:[\\s,=]|$)`);
  return pattern.test(helpText);
}

/** `mur run --help`'s stdout per binary; null when it could not be run or does not look like help. */
const helpCache = new Map<string, string | null>();

/**
 * Floor-level sanity check for whether `helpText` looks like `mur run --help` output at
 * all — not a parser, and not an attempt to identify which flags are present. Every real
 * `mur run --help` output has at least one `--flag`-shaped token and mentions `run`
 * somewhere, via its `Usage: mur run ...` line at minimum. Empty output, a stack trace, a
 * segfault message, or truncated binary garbage fails this check.
 */
function looksLikeHelpOutput(helpText: string): boolean {
  if (helpText.trim() === "") return false;
  return /--[a-zA-Z][\w-]*/.test(helpText) && /\brun\b/.test(helpText);
}

/**
 * Runs `mur run --help` once per binary path (execFileSync, utf8, timeout 5000, stdio "pipe"),
 * caching the answer: the help text, or null when the run failed for any reason (binary
 * missing, non-zero exit, timeout) or its output does not look like help at all (empty,
 * truncated, or garbled). The cache is per binary, since a caller passing `murBinary` can
 * have more than one `mur` in use in a process.
 */
function readRunHelp(binary: string): string | null {
  if (helpCache.has(binary)) return helpCache.get(binary) ?? null;
  let helpText: string | null;
  try {
    helpText = execFileSync(binary, ["run", "--help"], { encoding: "utf8", timeout: 5000, stdio: "pipe" });
  } catch {
    helpText = null;
  }
  if (helpText !== null && !looksLikeHelpOutput(helpText)) helpText = null;
  helpCache.set(binary, helpText);
  return helpText;
}

/**
 * Determines from `mur run --help` whether `--context` and `--resume` are real flags on
 * `binary`'s build, independent of whatever version it reports. The help text is read once
 * per binary and cached (see readRunHelp).
 *
 * If the probe itself fails for any reason (binary missing, non-zero exit, timeout),
 * that is treated as "unknown," not "absent": both flags are reported present, which
 * lets the launch proceed and — if the flag genuinely doesn't exist — fail loudly from
 * `mur run` itself with `mur`'s own argument-parsing error, rather than the SDK
 * erecting a wall on every I/O hiccup. The same "unknown" treatment applies when the
 * probe exits 0 but produces output that doesn't look like help text at all (empty,
 * truncated, or garbled) — that's not the same as help text that genuinely, correctly
 * documents the absence of a flag, so it must not be read as "absent" either.
 */
export function probeFlagCapabilities(binary: string): FlagCapabilities {
  const helpText = readRunHelp(binary);
  if (helpText === null) return { context: true, resume: true };
  return {
    context: helpListsFlag(helpText, "--context"),
    resume: helpListsFlag(helpText, "--resume"),
  };
}

/** Clears the process-lifetime cache of `mur run --help` text. Test-only — never call this from library code. */
export function resetFlagCapabilityCache(): void {
  helpCache.clear();
}

/** The number of leading whitespace characters of `line`. */
function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/**
 * The help entry of `--<flag>`: its header line and every following line up to, not including,
 * the first non-blank line indented no deeper than the header, joined and with every run of
 * whitespace collapsed to one space. Undefined when no header names the flag.
 *
 * A header is a line of `--<flag>` alone or behind a one-letter short form (`-v, --verbose`),
 * followed by whitespace, `=`, `,`, `<`, `[` or the line's end. When several lines match, the
 * least indented one is the header (the first of those on a tie): clap indents descriptions
 * deeper than headers, so a wrapped description line that starts with `--<flag>` is never it.
 * Blank lines inside an entry do not end it.
 */
function helpEntry(helpText: string, flag: string): string | undefined {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const header = new RegExp(`^(\\s*)(?:-[A-Za-z0-9], )?--${escaped}(?=[\\s=,<\\[]|$)`);
  const lines = helpText.split(/\r?\n/);

  let start = -1;
  let startIndent = Infinity;
  for (let i = 0; i < lines.length; i++) {
    const match = header.exec(lines[i]);
    if (match !== null && match[1].length < startIndent) {
      start = i;
      startIndent = match[1].length;
    }
  }
  if (start === -1) return undefined;

  const entry = [lines[start]];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() !== "" && indentOf(line) <= startIndent) break;
    entry.push(line);
  }
  return entry.join(" ").replace(/\s+/g, " ").trim();
}

/**
 * Whether `binary`'s `mur run --roster` takes `--workdir` and `--context`, read from
 * `mur run --help`: a flag is present when its own help entry contains `With --roster`
 * (case-sensitive, so `Not with --roster` does not count), and absent when its entry does
 * not, or when the help has no entry for it. Other entries are not read: `--deadline` and
 * `--containment` said `With --roster` before `--roster` took either flag.
 *
 * Shares the one cached `mur run --help` run with probeFlagCapabilities. When that run fails
 * or its output does not look like help, both are reported present, as probeFlagCapabilities
 * does: the launch goes ahead and a mur that refuses the flag ends it with its own words.
 */
export function probeRosterFlagCapabilities(binary: string): { workdir: boolean; context: boolean } {
  const helpText = readRunHelp(binary);
  if (helpText === null) return { workdir: true, context: true };
  const takes = (flag: string): boolean => helpEntry(helpText, flag)?.includes("With --roster") ?? false;
  return { workdir: takes("workdir"), context: takes("context") };
}

function capabilityMessage(capability: MurCapability, binary: string, source: MurBinarySource): string {
  const override = `If this detection is wrong, set ${CAPABILITY_OVERRIDE_ENV_VAR}=${capability} (or ${CAPABILITY_OVERRIDE_ENV_VAR}=all) to override it.`;
  if (capability === "roster-workdir" || capability === "roster-context") {
    const flag = capability === "roster-workdir" ? "workdir" : "context";
    return (
      `\`mur run --roster\` does not take --${flag} on this mur build: ` +
      `the --${flag} entry of \`mur run --help\` does not say what it does with --roster ` +
      `(binary: ${binary}, source: ${source}).\n` +
      override
    );
  }
  return (
    `mur run --${capability} is not supported by this mur build: ` +
    `\`mur run --help\` did not list --${capability} (binary: ${binary}, source: ${source}).\n` +
    override
  );
}

export class MurCapabilityError extends Error {
  readonly capability: MurCapability;

  constructor(capability: MurCapability, binary: string, source: MurBinarySource) {
    super(capabilityMessage(capability, binary, source));
    this.name = "MurCapabilityError";
    this.capability = capability;
  }
}

/**
 * Throws {@link MurCapabilityError} if `binary`'s `mur run --help` output doesn't list
 * `--context` or `--resume`, honoring {@link CAPABILITY_OVERRIDE_ENV_VAR} first.
 */
export function checkFlagCapability(
  capability: "context" | "resume",
  binary: string,
  source: MurBinarySource,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (isCapabilityOverridden(capability, env)) return;
  const probe = probeFlagCapabilities(binary);
  if (!probe[capability]) {
    throw new MurCapabilityError(capability, binary, source);
  }
}

/**
 * Throws MurCapabilityError (`roster-workdir` or `roster-context`) when `binary`'s
 * `mur run --roster` does not take `--<flag>`, honoring CAPABILITY_OVERRIDE_ENV_VAR first
 * under the name `roster-<flag>` (or `all`), before any probe runs.
 */
export function checkRosterFlagCapability(
  flag: "workdir" | "context",
  binary: string,
  source: MurBinarySource,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const capability: MurCapability = flag === "workdir" ? "roster-workdir" : "roster-context";
  if (isCapabilityOverridden(capability, env)) return;
  if (!probeRosterFlagCapabilities(binary)[flag]) {
    throw new MurCapabilityError(capability, binary, source);
  }
}

type Semver = readonly [number, number, number];

// No real, finite mur version can ever reach or exceed this. Used as the floor for
// capabilities that can't be probed for directly (see residueSupported below) — until
// a real mur version is known to exceed it, the honest default is "not supported."
export const UNRELEASED: Semver = [Infinity, Infinity, Infinity];

export function compareSemver(a: Semver, b: Semver): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

export function parseMurVersion(raw: string): Semver | null {
  const match = raw.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return [+match[1], +match[2], +match[3]];
}

/**
 * Whether the connected `mur` build is known to report leftover work (detached
 * shells, delegated children) on `CancelTask`. Residue is a response shape, not
 * a flag — there is no help text to probe for it ahead of a launch decision — so
 * this falls back to a version floor set to {@link UNRELEASED}, a sentinel no real
 * release can reach. That makes this always `false` against any released `mur`
 * today, which is intentional: reporting `false` when unsure is the honest default.
 */
export function residueSupported(version: string | null, env: NodeJS.ProcessEnv = process.env): boolean {
  if (isCapabilityOverridden("residue", env)) return true;
  if (version === null) return false;
  const parsed = parseMurVersion(version);
  if (parsed === null) return false;
  return compareSemver(parsed, UNRELEASED) >= 0;
}
