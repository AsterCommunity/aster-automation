/**
 * An in-memory repository of incident issues and their comments, shared by
 * any number of fake clients. Each client stands for one diagnostics writer
 * and can pause before or after any operation, so tests can interleave
 * concurrent writers deterministically (for example, both read before either
 * writes).
 */

import type { IncidentLedger } from "../src/automation-core.ts";
import type { CiClient } from "../src/ci-diagnostics.ts";
import { decodeIncidentRecord } from "../src/incident-log.ts";
import type { IncidentRecord } from "../src/incident-log.ts";
import type { GitHubApi } from "../src/github-client.ts";
import type { IssueComment, IssueRequest, WorkflowJob, WorkflowRun } from "../src/github-types.ts";
import { fakeClient } from "./fake-client.ts";
import { defined } from "./support.ts";

/** An incident issue as the store keeps it. */
export interface StoredIssue {
  number: number;
  state: string;
  body: string;
  labels: string[];
  title?: string;
  state_reason?: string | undefined;
}

/** A stored comment; `user` decides whether it is a trusted state record. */
export interface StoredComment {
  issue: number;
  id: number;
  body: string;
  user: { login: string; type: string };
}

/** The bot identity the action writes as. */
export const BOT = { login: "aster-automation[bot]", type: "Bot" } as const;

type HookedOperation = "listIssues" | "listOpenIssues" | "listIssueComments" | "createIssueComment" | "updateIssue" | "createIssue";

/**
 * Pauses of one writer. `before` runs before the operation and `after` once
 * it completed; both receive the 1-based count of that operation's calls by
 * this writer.
 */
export interface WriterHooks {
  before?: Partial<Record<HookedOperation, (call: number) => Promise<void> | void>>;
  after?: Partial<Record<HookedOperation, (call: number) => Promise<void> | void>>;
}

/** Jobs reported for every attempt unless a test replaces them. */
export const failedTests: WorkflowJob[] = [{ name: "Tests", status: "completed", conclusion: "failure", html_url: "https://example.test/job", steps: [] }];

/**
 * Creates a store.
 *
 * @param siblings - The runs a default-branch sweep lists for a commit.
 */
export function incidentStore(siblings: (sha: string) => WorkflowRun[] = () => []) {
  const issues: StoredIssue[] = [];
  const comments: StoredComment[] = [];
  let nextComment = 1000;
  const issue = (number: number): StoredIssue => defined(issues.find((candidate) => candidate.number === number), `issue #${number}`);

  /** A client for one writer. */
  function client(hooks: WriterHooks = {}): CiClient & Pick<GitHubApi, "getWorkflowRun" | "getWorkflowRunAttempt" | "listWorkflowRunAttemptJobs"> {
    const calls = new Map<HookedOperation, number>();
    async function hooked<T>(operation: HookedOperation, perform: () => T): Promise<T> {
      const call = (calls.get(operation) ?? 0) + 1;
      calls.set(operation, call);
      await hooks.before?.[operation]?.(call);
      const result = perform();
      await hooks.after?.[operation]?.(call);
      return result;
    }
    const copy = (stored: StoredIssue) => ({ ...stored, labels: [...stored.labels] });
    return fakeClient({
      ensureLabel: async () => {},
      getWorkflowRun: async (): Promise<WorkflowRun> => {
        throw new Error("GET /actions/runs failed (404): Not Found");
      },
      listWorkflowRunsForSha: async (sha) => siblings(sha),
      listWorkflowRunAttemptJobs: async () => failedTests,
      listPullsForCommit: async () => [],
      listIssues: (state = "open", labels = []) => hooked("listIssues", () => issues
        .filter((stored) => (state === "all" || stored.state === state) && labels.every((label) => stored.labels.includes(label)))
        .map(copy)),
      listOpenIssues: (labels = []) => hooked("listOpenIssues", () => issues.filter((stored) => stored.state === "open" && labels.every((label) => stored.labels.includes(label))).map(copy)),
      listIssueComments: (number) => hooked("listIssueComments", (): IssueComment[] => comments.filter((comment) => comment.issue === number).map((comment) => ({ ...comment }))),
      createIssueComment: (number, body) => hooked("createIssueComment", () => {
        issue(number);
        const comment = { issue: number, id: nextComment, body, user: { ...BOT } };
        nextComment += 1;
        comments.push(comment);
        return comment;
      }),
      createIssue: (request) => hooked("createIssue", () => {
        const created: StoredIssue = { number: issues.length + 1, state: "open", body: request.body ?? "", labels: [...(request.labels ?? [])] };
        if (request.title !== undefined) created.title = request.title;
        issues.push(created);
        return copy(created);
      }),
      updateIssue: (number, patch: IssueRequest) => hooked("updateIssue", () => {
        const stored = issue(number);
        if (patch.body !== undefined) stored.body = patch.body;
        if (patch.state !== undefined) stored.state = patch.state;
        if (patch.labels !== undefined) stored.labels = [...patch.labels];
        if ("state_reason" in patch) stored.state_reason = patch.state_reason;
        return copy(stored);
      }),
      addIssueLabels: async (number, names) => {
        const stored = issue(number);
        stored.labels = [...new Set([...stored.labels, ...names])];
      },
      removeIssueLabel: async (number, name) => {
        const stored = issue(number);
        stored.labels = stored.labels.filter((label) => label !== name);
      },
    });
  }

  return {
    issues,
    comments,
    client,
    issue,
    /** The state records of an issue, in comment order, including untrusted ones. */
    records: (number: number): IncidentRecord[] => comments
      .filter((comment) => comment.issue === number)
      .flatMap((comment) => {
        const record = decodeIncidentRecord(comment.body);
        return record ? [record] : [];
      }),
    /** Adds a comment as another author, for example a person. */
    comment: (number: number, body: string, user = { login: "someone", type: "User" }) => {
      comments.push({ issue: number, id: nextComment, body, user });
      nextComment += 1;
    },
  };
}

/** A promise that settles when `release` is called. */
export function gate(): { wait: Promise<void>; release: () => void } {
  let release = () => {};
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

/** Resolves once `count` callers have arrived; each caller waits for all. */
export function barrier(count: number): () => Promise<void> {
  const all = gate();
  let arrived = 0;
  return async () => {
    arrived += 1;
    if (arrived === count) all.release();
    await all.wait;
  };
}

/** Input of {@link earlierReleaseBody}. */
export interface EarlierReleaseIncident {
  fingerprint: string;
  runUrl: string;
  sha?: string;
  occurrences?: number;
  recoveryStreak?: number;
  verificationStatus?: string;
  /** The ledger comment of the release that introduced it; omitted for older incidents. */
  ledger?: IncidentLedger;
  jobs?: { name: string; step: string; url: string }[];
}

/**
 * An incident body exactly as releases before state records rendered it
 * (Rust CI on master, two successes to recover): the state lives in the
 * table rows and, from the run ledger release on, in the ledger comment.
 */
export function earlierReleaseBody({
  fingerprint,
  runUrl,
  sha = "abc123",
  occurrences = 1,
  recoveryStreak = 0,
  verificationStatus = "awaiting_verification",
  ledger,
  jobs = [{ name: "Tests", step: "See job log", url: runUrl }],
}: EarlierReleaseIncident): string {
  const rows = jobs.map((job) => `| ${job.name} | ${job.step} | [logs](${job.url}) |`).join("\n");
  const body = `<!-- asterdrive-ci-incident:${fingerprint} -->\n## CI failure\n\n| Field | Value |\n| --- | --- |\n| Workflow | Rust CI |\n| Branch | \`master\` |\n| Commit | \`${sha}\` |\n| Latest run | [open run](${runUrl}) |\n| Occurrences | ${occurrences} |\n| Recovery streak | ${recoveryStreak} / 2 |\n| Verification status | ${verificationStatus} |\n\n### Failed jobs\n\n| Job | Failed step | Details |\n| --- | --- | --- |\n${rows}\n\nThis issue is updated by trusted automation and closes after 2 consecutive successful runs of the same workflow and branch.`;
  if (!ledger) return body;
  const entries = ledger.entries.map((entry) => `${entry.kind}:${entry.key}@${entry.time ?? "?"}`).join(",");
  return `${body}\n<!-- aster-automation-ledger: ${ledger.floor} | ${entries} -->`;
}
