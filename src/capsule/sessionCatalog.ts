import { showContext } from "./conversation.js";
import type { Conversation, HarnessSession } from "./conversation.js";
import { stripUntrustedFence } from "./fence.js";
import { resolveMur } from "./murBinary.js";
import { listMurSessions, malformedOutput, MurListingError, murJsonObject, runMurSync } from "./murListing.js";

// The conversations of this project, as the thing a person picks from.
//
// Two records stand behind one row. A **session** (`ses_…`) is one run of the
// capsule: murmur keeps each run's records, its `trace.jsonl` among them, in a records
// directory outside the project, wherever `mur` keeps it — `mur trace list` names it,
// and this SDK computes no records path. A **conversation** (`ctx_…`) is the message
// record the run's tasks appended to: whatever `mur conversation show` returns for the
// context `mur trace list` names for the run. Resuming needs the conversation id — that
// is what a message carries — but a session id is what a person recognises and what
// `mur trace show` takes, so a row is a conversation wearing the id of the run that
// started it.
//
// The two are not one-to-one in either direction. A resumed launch is a second run
// of the same conversation, which is why rows are grouped by the context `mur` lists
// for each session rather than listed per session. And a run that reached no task
// minted no context and appended nothing, so it is no row at all.

/** A whole session id, and nothing that could name a path beside or above one. */
const SESSION_ID = /^ses_[0-9A-Za-z]+$/;

export interface SessionCatalogOptions {
  /** Path to the `mur` executable to ask. Without it, the first `mur` on $PATH. */
  murBinary?: string;
}

/** What `mur trace rm` removed for one session. A key is absent where mur printed null. */
export interface RemovedSession {
  sessionId: string;
  recordsDir?: string;
  sessionDir?: string;
  runningRecord?: string;
}

/**
 * Removes everything mur keeps for one ended session of `workdir`, for a session being
 * discarded, by asking `mur trace rm <sessionId> --workdir=<workdir> --json`: the session
 * directory in the work folder (its `out/` included), the records directory, and a stale
 * running record. The conversation record is kept: a conversation spans every session
 * that resumed it. The SDK deletes nothing itself.
 *
 * Returns what mur removed, or undefined when mur finds nothing of the session left
 * (`E-TRC-002`), which is not an error. A running session is refused with a
 * {@link MurListingError} whose `code` is `E-RUN-024`, and nothing is removed: stop it
 * first.
 *
 * An id that is not a whole `ses_…` id throws a `TypeError` before `mur` is run. A
 * `mur` whose `mur version --json` does not say it serves `trace rm --json` at the schema
 * the SDK reads throws {@link MurCommandNotServedError} before `trace rm` runs.
 * Otherwise it throws {@link MurBinaryNotFoundError} when there is no `mur`, and
 * {@link MurListingError} for any refusal — exit 2, clap's usage error, included — or for
 * output that is not the documented object.
 */
export function removeSessionRecords(
  workdir: string,
  sessionId: string,
  options: SessionCatalogOptions = {},
): RemovedSession | undefined {
  if (!SESSION_ID.test(sessionId)) {
    throw new TypeError(`not a session id: ${JSON.stringify(sessionId)}`);
  }
  const { binary } = resolveMur(options.murBinary, ["mur trace rm --json"]);
  let output;
  try {
    output = runMurSync(binary, "mur trace rm --json", ["trace", "rm", sessionId, `--workdir=${workdir}`, "--json"]);
  } catch (err) {
    if (err instanceof MurListingError && err.code === "E-TRC-002") return undefined;
    throw err;
  }
  const parsed = murJsonObject(binary, "mur trace rm --json", output);
  const wrong = (what: string) => malformedOutput(binary, "mur trace rm --json", what, output.stderr);
  if (typeof parsed.session_id !== "string") throw wrong("session_id is not a string");

  const removed: RemovedSession = { sessionId: parsed.session_id };
  for (const [key, field] of [
    ["records_dir", "recordsDir"],
    ["session_dir", "sessionDir"],
    ["running_record", "runningRecord"],
  ] as const) {
    const value = parsed[key];
    if (typeof value !== "string" && value !== null) throw wrong(`${key} is neither a string nor null`);
    if (typeof value === "string" && value !== "") removed[field] = value;
  }
  return removed;
}

export interface GroupedSession {
  /**
   * The run that started this conversation: `ses_…`, the id the row is named by.
   *
   * The *first* run rather than the latest, so the name holds still. Resuming starts
   * another run against the same conversation, and a row whose id changed every time
   * it was continued would be a poor thing to write down or to type back.
   */
  sessionId: string;
  /** Every run of this conversation, newest first — all of them ids `--resume` takes. */
  sessionIds: readonly string[];
  /** The conversation those runs wrote, and the id a resumed launch sends. */
  contextId: string;
  /**
   * When this conversation was last picked up: the start of its most recent run, the
   * `started_at` `mur trace list` gives that session.
   *
   * What the list is ordered by, so continuing a conversation moves it back to the
   * top — the row's position tracks when you were last in it, not when it began.
   */
  createdAt: Date | undefined;
  /** The first thing the user said in it, for recognising the row. */
  firstPrompt: string | undefined;
  messageCount: number;
  /**
   * Which of the two things murmur writes for a conversation stands behind this row.
   *
   * `record` is a `conversation.jsonl`, and `firstPrompt` and `messageCount` come
   * from it. `harness` is a capsule on `inference.transport: process`, whose harness
   * owns the conversation: murmur keeps only the session id it answers to, so those
   * two fields have nothing behind them and a caller with its own transcript is the
   * one that can fill them.
   */
  heldBy: "record" | "harness";
}

function firstUserText(conversation: Conversation): string | undefined {
  const firstUser = conversation.messages.find((m) => m.role === "user");
  if (!firstUser) return undefined;
  const content = firstUser.content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .map((block) =>
              typeof block === "object" && block !== null && typeof (block as Record<string, unknown>).text === "string"
                ? ((block as Record<string, unknown>).text as string)
                : "",
            )
            .join("")
        : "";
  const stripped = stripUntrustedFence(text).trim();
  return stripped === "" ? undefined : stripped;
}

interface Run {
  sessionId: string;
  startedAt: Date | undefined;
}

/** How many `mur conversation show` runs `listGroupedSessions` keeps going at once. */
const SHOW_CONCURRENCY = 8;

/** `items` mapped by `fn`, at most `limit` at a time, in `items`' order; rejects with the first rejection. */
async function mapPooled<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Every conversation of this project that can be continued, most recently used first.
 *
 * One row per conversation, not per session directory. Resuming reuses the
 * conversation id, so a conversation entered three times has three runs behind it —
 * listing those as three rows would show the same first prompt and the same message
 * count three times over, since all three name one record.
 *
 * A conversation is continuable if either of the two things murmur keeps for one
 * is there: the messages it records itself, or — on `inference.transport: process`,
 * where the harness owns the conversation and murmur records no messages at all — the
 * harness session naming the session the harness answers to. A row from the second
 * carries no `firstPrompt` and a `messageCount` of 0, because murmur holds neither;
 * `heldBy` says so, and a caller keeping its own transcript fills them in.
 *
 * Runs whose listed context has neither are dropped the same way taskless ones are:
 * recording can be off, or a record can be deleted, and either way there is nothing
 * to continue. So is a context `mur conversation show` fails to show.
 *
 * The runs come from `mur trace list --workdir=<workdir> --json`: each session's id,
 * its `started_at` and the `context_id` of its first task. Each context is then shown
 * once with `mur conversation show --json`, a few at a time. A project that has never been run lists
 * nothing. A `mur` whose `mur version --json` does not say it serves `trace list --json`
 * and `conversation show --json` at the schema the SDK reads rejects with
 * {@link MurCommandNotServedError} before the listing runs; there is no fallback to
 * reading the filesystem. A refusal of the listing rejects with {@link MurListingError},
 * and so does an exit 2 from `conversation show`, clap's usage error. No `mur` at all
 * rejects with {@link MurBinaryNotFoundError}.
 */
export async function listGroupedSessions(workdir: string, options: SessionCatalogOptions = {}): Promise<GroupedSession[]> {
  const { binary } = resolveMur(options.murBinary, ["mur trace list --json", "mur conversation show --json"]);
  const listed = await listMurSessions(binary, workdir);

  // Runs of the same conversation, gathered before any context is shown — one
  // `mur conversation show` per conversation rather than one per run.
  const byContext = new Map<string, Run[]>();
  for (const entry of listed) {
    if (!entry.contextId) continue;

    const runs = byContext.get(entry.contextId) ?? [];
    runs.push({ sessionId: entry.sessionId, startedAt: entry.startedAt });
    byContext.set(entry.contextId, runs);
  }

  const contexts = [...byContext];
  const shownByContext = await mapPooled(contexts, SHOW_CONCURRENCY, async ([contextId]) => {
    try {
      return await showContext(binary, contextId);
    } catch (err) {
      // A context mur could not show is one this row cannot be built from; a mur that
      // cannot show any is the caller's to hear about. Exit 2 is clap's usage error, an
      // answer to how mur was asked rather than about this context.
      if (err instanceof MurListingError && err.exitCode !== 2) return undefined;
      throw err;
    }
  });

  const sessions: GroupedSession[] = [];
  for (const [i, [contextId, runs]] of contexts.entries()) {
    const shown = shownByContext[i];
    if (shown === undefined) continue;

    // A recorded conversation is the better answer wherever there is one: murmur
    // records it fully.
    let conversation: Conversation | undefined;
    let harness: HarnessSession | undefined;
    if (shown.hasRecord) conversation = shown.conversation;
    else if (shown.harnessSession) harness = shown.harnessSession;
    else continue;

    // Oldest first: the run at the front named the conversation and keeps naming it,
    // the one at the back is when it was last picked up.
    runs.sort((a, b) => (a.startedAt?.getTime() ?? 0) - (b.startedAt?.getTime() ?? 0));
    const origin = runs[0];
    const latest = runs[runs.length - 1];

    sessions.push({
      sessionId: origin.sessionId,
      sessionIds: runs.map((run) => run.sessionId).reverse(),
      contextId,
      createdAt: latest.startedAt ?? conversation?.createdAt ?? harness?.createdAt,
      firstPrompt: conversation ? firstUserText(conversation) : undefined,
      messageCount: conversation ? conversation.messages.length : 0,
      heldBy: conversation ? "record" : "harness",
    });
  }

  sessions.sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0));
  return sessions;
}

/**
 * The conversation `id` names, by any run of it or by its own id.
 *
 * Every run counts, not just the one the list is named by: the session header of a
 * resumed launch, `mur trace show` and the workdir itself all show ids of later
 * runs, and an id a person can see is an id they can reasonably type back. `ctx_…`
 * is accepted too, being what a record directory on disk is named.
 */
export async function findGroupedSession(
  workdir: string,
  id: string,
  options: SessionCatalogOptions = {},
): Promise<GroupedSession | undefined> {
  const sessions = await listGroupedSessions(workdir, options);
  return sessions.find((s) => s.contextId === id || s.sessionIds.includes(id));
}
