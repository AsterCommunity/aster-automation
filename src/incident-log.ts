/**
 * Append-only state of a CI incident issue.
 *
 * Default-branch diagnostics for different commits run concurrently, and
 * GitHub issues have no compare-and-swap: two events that each read an issue
 * body and write it back whole would drop each other's counts. Incident state
 * therefore lives in issue comments that are only ever added, never edited.
 * Each counted run becomes one state record (a comment with a hidden JSON
 * marker), and the state is derived by replaying all records in comment id
 * order, which is the order GitHub accepted them in. Concurrent writers append
 * instead of overwriting, so no record is lost; the issue body is a summary
 * rendered from the replay that any writer may refresh.
 *
 * Replay applies exactly the counting rules a single writer applies, record by
 * record, so the derived state is the one a serial execution in comment order
 * would produce, and a record whose run was already counted (a redelivery, or
 * two writers racing on the same run) is a no-op. Nothing in the replay
 * depends on which writer appended a record or on what it saw when it did.
 *
 * Incidents written by earlier releases kept their state in the body. The
 * first writer to touch one appends a baseline record copied from that body;
 * the first baseline in comment order wins, so racing migrations agree.
 */

import { compareRunPoints, ledgerHasSeen, ledgerHasSeenFailure, newestRunPoint, recordInLedger } from "./automation-core.ts";
import type { IncidentJob, IncidentLedger, LedgerEntry, LedgerKind, RunPoint } from "./automation-core.ts";
import { arrayOf, boolean, field, nullable, number, property, requireObject, string } from "./decode.ts";
import type { IssueComment } from "./github-types.ts";

/** What an incident shows about its newest counted failure. */
export interface FailureDetails {
  /** Link to the failed run. */
  runUrl: string | null;
  /** Commit of the failed run. */
  sha: string;
  failedJobs: IncidentJob[];
  /** Whether the failure looked like a runner or service problem. */
  infrastructure: boolean;
}

/**
 * A run counted toward an incident:
 * - `failure`: a failed attempt with this incident's fingerprint;
 * - `success`: a successful attempt of the incident's workflow and branch;
 * - `reset`: a failure of the same workflow and branch with another
 *   fingerprint, which restarts this incident's recovery.
 */
export type IncidentEvent =
  | { kind: "failure"; point: RunPoint; details: FailureDetails }
  | { kind: "success"; point: RunPoint }
  | { kind: "reset"; point: RunPoint };

/** The state an incident starts its replay from. */
export interface IncidentBaseline {
  occurrences: number;
  recoveryStreak: number;
  verificationStatus: string;
  /** Whether the incident was open; replay tracks it from here. */
  open: boolean;
  ledger: IncidentLedger;
  /** The newest counted failure, or null when none is known. */
  latest: FailureDetails | null;
}

/** One state record of an incident's comment log. */
export type IncidentRecord = IncidentEvent | { kind: "baseline"; baseline: IncidentBaseline };

/** A replayable event and the id of the comment that holds it. */
export interface LoggedEvent {
  id: number;
  event: IncidentEvent;
}

/** The trusted state records of an incident, in comment id order. */
export interface IncidentLog {
  /** The first baseline record, if the incident was migrated. */
  baseline: IncidentBaseline | undefined;
  events: LoggedEvent[];
  /** Ids of every trusted record, baselines included; a change means new records. */
  ids: number[];
}

/** The state derived by replaying an incident's records. */
export interface DerivedIncident extends IncidentBaseline {
  /** Run keys of the reset records already applied. */
  resets: readonly string[];
  /**
   * Comment id of the record that last decided whether the incident is open
   * (a failure that reopened it or a success that closed it); null when no
   * record did. Only the writer of that record, or of a later one, sets the
   * issue state, so a writer never reverts a decision it did not see.
   */
  lastTransition: number | null;
}

/**
 * How a record changed the state: `failure` (counted, restarts recovery and
 * opens the incident), `late_failure` (counted, but it completed before runs
 * already counted, so it only adds an occurrence), `success` (one recovery
 * step) or `reset` (another fingerprint's failure restarted recovery).
 */
export type IncidentEffect = "failure" | "late_failure" | "success" | "reset";

/** The state of an incident created by this release before any record. */
export const EMPTY_BASELINE: IncidentBaseline = {
  occurrences: 0,
  recoveryStreak: 0,
  verificationStatus: "awaiting_verification",
  open: true,
  ledger: { floor: -1, entries: [] },
  latest: null,
};

/**
 * Applies one event to an incident's state with the incident counting rules.
 *
 * - A failure counts once, whatever order it is seen in (including the legacy
 *   `<id>.0` sentinel for any attempt of a run). One that completed before the
 *   newest counted run only adds an occurrence: it does not restart recovery,
 *   reopen the incident or replace its latest failure.
 * - A success counts once, and only when it completed after the newest counted
 *   failure; a successful rerun of the failing run is such a success. The
 *   success that reaches `recoverySuccesses` closes the incident.
 * - A reset applies once per run, only while the incident is open and only
 *   when the other failure did not complete before runs already counted.
 *
 * @param state - State before the event.
 * @param event - The event.
 * @param recoverySuccesses - Consecutive successes that close an incident.
 * @param id - Comment id of the event's record, kept as `lastTransition`.
 * @returns The new state and the effect, or null when the event changes nothing.
 */
export function applyIncidentEvent(state: DerivedIncident, event: IncidentEvent, recoverySuccesses: number, id: number): { state: DerivedIncident; effect: IncidentEffect } | null {
  const { point } = event;
  if (event.kind === "failure") {
    if (ledgerHasSeenFailure(state.ledger, point)) return null;
    const newest = newestRunPoint(state.ledger.entries);
    const counted = { ...state, ledger: recordInLedger(state.ledger, "f", point), occurrences: state.occurrences + 1 };
    // A late failure keeps the latest failure, unless none was recorded yet:
    // a success can be recorded before the first failure of a new incident
    // when another commit's event finds the issue between its creation and
    // its first record.
    if (newest && compareRunPoints(point, newest) < 0) return { state: { ...counted, latest: state.latest ?? event.details }, effect: "late_failure" };
    return {
      state: { ...counted, recoveryStreak: 0, verificationStatus: "awaiting_verification", open: true, latest: event.details, lastTransition: id },
      effect: "failure",
    };
  }
  if (event.kind === "success") {
    if (ledgerHasSeen(state.ledger, point)) return null;
    const latestFailure = newestRunPoint(state.ledger.entries.filter((entry) => entry.kind === "f"));
    if (latestFailure && compareRunPoints(point, latestFailure) <= 0) return null;
    const recoveryStreak = state.recoveryStreak + 1;
    const recovered = recoveryStreak >= recoverySuccesses;
    return {
      state: {
        ...state,
        ledger: recordInLedger(state.ledger, "s", point),
        recoveryStreak,
        verificationStatus: recovered ? "recovered" : "recovering",
        ...(recovered ? { open: false, lastTransition: id } : {}),
      },
      effect: "success",
    };
  }
  // A reset only changes a recovery in progress; recording one that changes
  // nothing would let a later redelivery of the same run reset real progress.
  if (state.resets.includes(point.key) || !state.open || state.recoveryStreak === 0) return null;
  const newest = newestRunPoint(state.ledger.entries);
  if (newest && compareRunPoints(point, newest) < 0) return null;
  return { state: { ...state, recoveryStreak: 0, resets: [...state.resets, point.key] }, effect: "reset" };
}

/** The state before any event, starting from `baseline`. */
export function initialIncident(baseline: IncidentBaseline): DerivedIncident {
  return { ...baseline, resets: [], lastTransition: null };
}

/**
 * Replays an incident's events over its baseline.
 *
 * @param baseline - The migrated state, or {@link EMPTY_BASELINE}.
 * @param events - Events in comment id order.
 * @param recoverySuccesses - Consecutive successes that close an incident.
 */
export function deriveIncident(baseline: IncidentBaseline, events: readonly LoggedEvent[], recoverySuccesses: number): DerivedIncident {
  return events.reduce((state, { id, event }) => applyIncidentEvent(state, event, recoverySuccesses, id)?.state ?? state, initialIncident(baseline));
}

/**
 * The comment id of the first record of `event` (same kind and run), which
 * is the one replay applies; later duplicates are no-ops.
 */
export function firstRecordId(log: IncidentLog, event: IncidentEvent): number | undefined {
  return log.events.find((logged) => logged.event.kind === event.kind && logged.event.point.key === event.point.key)?.id;
}

const RECORD_PATTERN = /<!-- aster-automation-incident-record (.*?) -->/s;
const RUN_KEY = /^\d+\.\d+$/;

// JSON with `<` and `>` escaped, so job names cannot close the HTML comment
// that hides the record; JSON.parse restores them.
function hiddenJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
}

function pointJson(point: RunPoint): { run: string; time: number | null } {
  return { run: point.key, time: point.time };
}

function detailsJson(details: FailureDetails) {
  return {
    runUrl: details.runUrl,
    sha: details.sha,
    jobs: details.failedJobs.map((job) => ({ name: job.name, step: job.failedStep, url: job.url })),
    infrastructure: details.infrastructure,
  };
}

function recordJson(record: IncidentRecord) {
  if (record.kind === "baseline") {
    const { baseline } = record;
    return {
      v: 1,
      kind: "baseline",
      occurrences: baseline.occurrences,
      recoveryStreak: baseline.recoveryStreak,
      verificationStatus: baseline.verificationStatus,
      open: baseline.open,
      floor: baseline.ledger.floor,
      entries: baseline.ledger.entries.map((entry) => ({ kind: entry.kind, ...pointJson(entry) })),
      latest: baseline.latest ? detailsJson(baseline.latest) : null,
    };
  }
  if (record.kind === "failure") return { v: 1, kind: record.kind, ...pointJson(record.point), ...detailsJson(record.details) };
  return { v: 1, kind: record.kind, ...pointJson(record.point) };
}

/**
 * Renders a state record as a comment body: the hidden machine-readable
 * record followed by `note` for people reading the issue.
 */
export function encodeIncidentRecord(record: IncidentRecord, note: string): string {
  return `<!-- aster-automation-incident-record ${hiddenJson(recordJson(record))} -->\n${note}\n\n_State record of trusted automation; editing or deleting it changes the incident's counts._`;
}

const runKey = (value: unknown, path: string): string => {
  const key = string(value, path);
  if (!RUN_KEY.test(key)) throw new Error(`${path} must be <run id>.<attempt>`);
  return key;
};

const count = (value: unknown, path: string): number => {
  const result = number(value, path);
  if (!Number.isSafeInteger(result) || result < -1) throw new Error(`${path} must be an integer`);
  return result;
};

function decodePoint(value: unknown, path: string): RunPoint {
  field(value, "run", `${path}.run`, runKey);
  field(value, "time", `${path}.time`, nullable(count));
  return { key: value.run, time: value.time };
}

function decodeJob(value: unknown, path: string): IncidentJob {
  requireObject(value, path);
  field(value, "name", `${path}.name`, string);
  field(value, "step", `${path}.step`, string);
  field(value, "url", `${path}.url`, nullable(string));
  return { name: value.name, failedStep: value.step, url: value.url };
}

// The record shapes differ from the in-memory ones (`run` for `key`, `step`
// for `failedStep`), so nested values are taken from the decoders' results
// rather than narrowed in place.
function decodeDetails(value: unknown, path: string): FailureDetails {
  requireObject(value, path);
  field(value, "runUrl", `${path}.runUrl`, nullable(string));
  field(value, "sha", `${path}.sha`, string);
  field(value, "infrastructure", `${path}.infrastructure`, boolean);
  const failedJobs = arrayOf(decodeJob)(property(value, "jobs"), `${path}.jobs`);
  return { runUrl: value.runUrl, sha: value.sha, failedJobs, infrastructure: value.infrastructure };
}

function decodeEntry(value: unknown, path: string): LedgerEntry {
  requireObject(value, path);
  field(value, "kind", `${path}.kind`, string);
  if (value.kind !== "f" && value.kind !== "s") throw new Error(`${path}.kind must be f or s`);
  const kind: LedgerKind = value.kind;
  return { kind, ...decodePoint(value, path) };
}

function decodeRecord(value: unknown): IncidentRecord {
  const path = "record";
  requireObject(value, path);
  field(value, "v", `${path}.v`, number);
  if (value.v !== 1) throw new Error(`${path}.v must be 1`);
  field(value, "kind", `${path}.kind`, string);
  switch (value.kind) {
    case "failure":
      return { kind: "failure", point: decodePoint(value, path), details: decodeDetails(value, path) };
    case "success":
    case "reset":
      return { kind: value.kind, point: decodePoint(value, path) };
    case "baseline":
      field(value, "occurrences", `${path}.occurrences`, count);
      field(value, "recoveryStreak", `${path}.recoveryStreak`, count);
      field(value, "verificationStatus", `${path}.verificationStatus`, string);
      field(value, "open", `${path}.open`, boolean);
      field(value, "floor", `${path}.floor`, count);
      return {
        kind: "baseline",
        baseline: {
          occurrences: value.occurrences,
          recoveryStreak: value.recoveryStreak,
          verificationStatus: value.verificationStatus,
          open: value.open,
          ledger: { floor: value.floor, entries: arrayOf(decodeEntry)(property(value, "entries"), `${path}.entries`) },
          latest: nullable(decodeDetails)(property(value, "latest"), `${path}.latest`),
        },
      };
    default:
      throw new Error(`${path}.kind is unknown`);
  }
}

/**
 * Reads the state record in a comment body.
 *
 * @returns The record, or null when the body holds none or a malformed one; a
 *   malformed record is skipped rather than failing the whole incident.
 */
export function decodeIncidentRecord(body: string | null | undefined): IncidentRecord | null {
  const match = RECORD_PATTERN.exec(body || "");
  if (!match) return null;
  try {
    const payload: unknown = JSON.parse(match[1] ?? "");
    return decodeRecord(payload);
  } catch {
    return null;
  }
}

/**
 * Collects the trusted state records of an incident from its comments.
 *
 * Only bot authors (GitHub Apps and `github-actions`) are trusted: on a public
 * repository anyone may comment, while editing the body that held the state
 * before needed triage access. Records are ordered by comment id, which
 * GitHub assigns in creation order.
 *
 * @param comments - All comments of the issue, in any order.
 */
export function readIncidentLog(comments: readonly IssueComment[]): IncidentLog {
  const records = comments
    .filter((comment) => comment.user?.type === "Bot")
    .flatMap((comment) => {
      const record = decodeIncidentRecord(comment.body);
      return record ? [{ id: comment.id, record }] : [];
    })
    .sort((left, right) => left.id - right.id);
  let baseline: IncidentBaseline | undefined;
  const events: LoggedEvent[] = [];
  for (const { id, record } of records) {
    if (record.kind === "baseline") baseline ??= record.baseline;
    else events.push({ id, event: record });
  }
  return { baseline, events, ids: records.map((record) => record.id) };
}

/**
 * The newest failure an earlier release rendered into an incident body: the
 * latest run link, the commit and the failed jobs table.
 *
 * @param body - Body written by an earlier release.
 * @param infrastructure - Whether the issue carries the infrastructure label.
 * @returns The details, or null when the body names no run.
 */
export function failureDetailsFromBody(body: string, infrastructure: boolean): FailureDetails | null {
  const runUrl = body.match(/\| Latest run \| \[open run\]\(([^)]*)\) \|/)?.[1];
  if (runUrl === undefined) return null;
  const sha = body.match(/\| Commit \| `([^`]*)` \|/)?.[1] ?? "-";
  // The heading is matched as a whole line, so a job named after it cannot cut the table.
  const table = body.split(/^### Failed jobs$/m)[1] ?? "";
  // Cells were escaped by `escapeMarkdownCell`, which turns `|` into `\|`; an
  // escaped pipe is never surrounded by spaces, so ` | ` separates cells.
  const failedJobs = table.split("\n").flatMap((line): IncidentJob[] => {
    const row = /^\| (.*?) \| (.*?) \| \[logs\]\((.*)\) \|$/.exec(line);
    if (!row) return [];
    const unescape = (cell: string | undefined): string => (cell ?? "").replace(/\\\|/g, "|");
    const url = row[3] ?? "";
    return [{ name: unescape(row[1]), failedStep: unescape(row[2]), url: url === runUrl ? null : url }];
  });
  return { runUrl, sha, failedJobs, infrastructure };
}
