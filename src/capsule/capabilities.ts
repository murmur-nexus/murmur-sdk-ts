import { execFileSync } from "node:child_process";

export type MurCapability = "context" | "resume" | "residue";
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

const cache = new Map<string, FlagCapabilities>();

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
 * Probes `mur run --help` once per binary path (the result is cached per binary, since a
 * caller passing `murBinary` can have more than one `mur` in use in a process) to
 * determine whether `--context` and `--resume` are real flags on that build,
 * independent of whatever version it reports.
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
  const cached = cache.get(binary);
  if (cached !== undefined) return cached;

  let helpText: string;
  try {
    helpText = execFileSync(binary, ["run", "--help"], { encoding: "utf8", timeout: 5000, stdio: "pipe" });
  } catch {
    const unknown = { context: true, resume: true };
    cache.set(binary, unknown);
    return unknown;
  }

  if (!looksLikeHelpOutput(helpText)) {
    const unknown = { context: true, resume: true };
    cache.set(binary, unknown);
    return unknown;
  }

  const probed = {
    context: helpListsFlag(helpText, "--context"),
    resume: helpListsFlag(helpText, "--resume"),
  };
  cache.set(binary, probed);
  return probed;
}

/** Clears the process-lifetime probe cache. Test-only — never call this from library code. */
export function resetFlagCapabilityCache(): void {
  cache.clear();
}

export class MurCapabilityError extends Error {
  readonly capability: MurCapability;

  constructor(capability: MurCapability, binary: string, source: MurBinarySource) {
    super(
      `mur run --${capability} is not supported by this mur build: ` +
        `\`mur run --help\` did not list --${capability} (binary: ${binary}, source: ${source}).\n` +
        `If this detection is wrong, set ${CAPABILITY_OVERRIDE_ENV_VAR}=${capability} ` +
        `(or ${CAPABILITY_OVERRIDE_ENV_VAR}=all) to override it.`,
    );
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
