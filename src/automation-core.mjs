import { createHash } from "node:crypto";

function escapeRegex(value) {
  return value.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
}

export function globToRegex(pattern) {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char !== "*") {
      source += escapeRegex(char);
      continue;
    }
    const isDouble = pattern[index + 1] === "*";
    if (!isDouble) {
      source += "[^/]*";
      continue;
    }
    index += 1;
    if (pattern[index + 1] === "/") {
      index += 1;
      source += "(?:.*/)?";
    } else {
      source += ".*";
    }
  }
  return new RegExp(`^${source}$`);
}

export function matchesAnyPath(path, patterns) {
  return patterns.some((pattern) => globToRegex(pattern).test(path));
}

// Path patterns that match none of the given tracked files, with the label
// rules and workflows that reference them. Patterns are deduplicated across
// sections and reported in first-seen order.
export function deadPathPatterns(config, files) {
  const entries = [
    ...config.labels.rules.map((rule) => ({ kind: "label", owner: rule.label, paths: rule.paths })),
    ...config.workflows.map((workflow) => ({ kind: "workflow", owner: workflow.name, paths: workflow.paths })),
  ];
  const dead = new Map();
  for (const entry of entries) {
    for (const pattern of entry.paths) {
      if (files.some((file) => globToRegex(pattern).test(file))) continue;
      const owner = `${entry.kind}: ${entry.owner}`;
      const record = dead.get(pattern) ?? { pattern, owners: [] };
      if (!record.owners.includes(owner)) record.owners.push(owner);
      dead.set(pattern, record);
    }
  }
  return [...dead.values()];
}

export function labelsForFiles(files, config) {
  return config.labels.rules
    .filter((rule) => files.some((file) => matchesAnyPath(file, rule.paths)))
    .map((rule) => rule.label);
}

export function expectedWorkflows(files, config) {
  return config.workflows
    .filter((workflow) => files.some((file) => matchesAnyPath(file, workflow.paths)))
    .map((workflow) => workflow.name);
}

export function classifyCheckRuns(checkRuns, expectedNames) {
  const byWorkflow = new Map();
  for (const run of checkRuns) {
    if (!expectedNames.includes(run.workflowName)) continue;
    const current = byWorkflow.get(run.workflowName);
    if (!current || new Date(run.startedAt || 0) >= new Date(current.startedAt || 0)) byWorkflow.set(run.workflowName, run);
  }
  return expectedNames.map((name) => {
    const run = byWorkflow.get(name);
    if (!run) return { name, state: "pending", failedJobs: [] };
    const jobs = run.jobs || [];
    const failedJobs = jobs.filter((job) => ["failure", "timed_out", "action_required"].includes(job.conclusion));
    const cancelledJobs = jobs.filter((job) => ["cancelled", "stale"].includes(job.conclusion));
    const unfinishedJobs = jobs.filter((job) => job.status !== "completed");
    if (failedJobs.length > 0) return { ...run, name, state: "failure", failedJobs };
    if (cancelledJobs.length > 0) return { ...run, name, state: "cancelled", failedJobs: cancelledJobs };
    if (["failure", "timed_out", "action_required"].includes(run.conclusion)) return { ...run, name, state: "failure", failedJobs: [] };
    if (["cancelled", "stale"].includes(run.conclusion)) return { ...run, name, state: "cancelled", failedJobs: [] };
    if (run.status !== "completed" || unfinishedJobs.length > 0) return { ...run, name, state: "pending", failedJobs: [] };
    return { ...run, name, state: "success", failedJobs: [] };
  });
}

export function gateConclusion(workflows) {
  if (workflows.some((workflow) => ["failure", "cancelled"].includes(workflow.state))) {
    return { status: "completed", conclusion: "failure" };
  }
  if (workflows.some((workflow) => workflow.state === "pending")) return { status: "in_progress", conclusion: null };
  return { status: "completed", conclusion: "success" };
}

function statusIcon(state) {
  if (state === "success") return "PASS";
  if (state === "pending") return "WAIT";
  if (state === "cancelled") return "CANCELLED";
  return "FAIL";
}

function failedStep(job) {
  return job.steps?.find((step) => step.conclusion === "failure")?.name || "See job log";
}

export function escapeMarkdownCell(value) {
  return String(value ?? "-").replace(/\r?\n/g, " ").replace(/\|/g, "\\|").replace(/[<>]/g, "");
}

export function diagnosticHints(workflows, config) {
  const text = workflows
    .flatMap((workflow) => workflow.failedJobs || [])
    .flatMap((job) => [job.name, ...((job.steps || []).map((step) => step.name))])
    .join(" ");
  return config.diagnosticHints
    .filter((hint) => new RegExp(hint.pattern, "i").test(text))
    .map((hint) => hint.message)
    .slice(0, 4);
}

export function renderDiagnosticsComment({ sha, workflows }, config) {
  const rows = workflows.map((workflow) => {
    const failed = workflow.failedJobs?.[0];
    const detail = failed ? `${escapeMarkdownCell(failed.name)}: ${escapeMarkdownCell(failedStep(failed))}` : "-";
    const url = failed?.htmlUrl || workflow.htmlUrl;
    return `| ${escapeMarkdownCell(workflow.name)} | ${statusIcon(workflow.state)} | ${url ? `[${detail}](${url})` : detail} |`;
  });
  const hints = diagnosticHints(workflows, config);
  const allPassed = workflows.every((workflow) => workflow.state === "success");
  const hintSection = hints.length > 0 ? `\n\n### Suggested checks\n\n${hints.map((hint) => `- ${hint}`).join("\n")}` : "";
  return `${config.gate.commentMarker}\n## ${allPassed ? "CI diagnostics resolved" : "CI diagnostics"} for \`${sha.slice(0, 12)}\`\n\n| Workflow | Result | First failing job/step |\n| --- | --- | --- |\n${rows.join("\n")}${hintSection}\n\n_This comment is updated in place for the latest PR head._`;
}

export function incidentFingerprint({ workflowName, branch, failedJobs }) {
  const normalizedJobs = [...failedJobs].map((job) => job.name).sort().join("|");
  return createHash("sha256").update(`${workflowName}\n${branch}\n${normalizedJobs}`).digest("hex").slice(0, 20);
}

export function incidentMarker(fingerprint, config) {
  return `<!-- ${config.gate.incidentMarkerPrefix}:${fingerprint} -->`;
}

// Runs already counted toward an incident.
//
// A run point is its identity (`<id>.<attempt>`: a rerun keeps the id and
// increments the attempt) plus its completion time. Points are ordered by
// completion time, then id, then attempt; ids and attempts alone say nothing
// about when an attempt finished.
//
// The ledger records counted points as `f:<id>.<attempt>@<seconds>` (failures)
// and `s:...` (successes). Sweeps and redeliveries revisit runs in any order,
// so counting is decided by membership: an older run that completes late is
// still new. The ledger keeps the newest entries; `floor` is the latest time
// among evicted ones, and anything at or before it counts as already seen.
// That bounds the ledger at the cost of possibly not counting a run that was
// never seen yet but finished before the floor, never of counting one twice.
// A completion time can be unknown (`?`, a legacy failure whose run is gone);
// such a point is ordered by id and attempt instead of being treated as the
// earliest.
const LEDGER_PATTERN = /<!-- aster-automation-ledger: (-?\d+) \| ([^>]*?) ?-->/;
const LEDGER_ENTRY = /^([fs]):(\d+\.\d+)@(\d+|\?)$/;

// Whether a failure of `point` was already counted, including the legacy
// sentinel `<id>.0` that stands for any attempt of the run.
export function ledgerHasSeenFailure(ledger, point) {
  const runId = point.key.split(".")[0];
  return ledgerHasSeen(ledger, point) || ledger.entries.some((entry) => entry.kind === "f" && entry.key === `${runId}.0`);
}
const LEDGER_LIMIT = 200;

export function runKey(run) {
  return `${run.id}.${run.run_attempt || 1}`;
}

export function runPoint(run) {
  const completed = Date.parse(run.updated_at || run.run_started_at || run.created_at || "");
  return { key: runKey(run), time: Number.isFinite(completed) ? Math.floor(completed / 1000) : 0 };
}

export function compareRunPoints(left, right) {
  const [leftId, leftAttempt] = left.key.split(".").map(Number);
  const [rightId, rightAttempt] = right.key.split(".").map(Number);
  const byTime = left.time === null || right.time === null ? 0 : left.time - right.time;
  return byTime || leftId - rightId || leftAttempt - rightAttempt;
}

export function newestRunPoint(points) {
  return points.reduce((newest, point) => (!newest || compareRunPoints(point, newest) > 0 ? point : newest), undefined);
}

export function parseIncidentLedger(body) {
  const match = LEDGER_PATTERN.exec(body || "");
  if (!match) return null;
  const entries = match[2].split(",").flatMap((raw) => {
    const entry = LEDGER_ENTRY.exec(raw.trim());
    return entry ? [{ kind: entry[1], key: entry[2], time: entry[3] === "?" ? null : Number(entry[3]) }] : [];
  });
  return { floor: Number(match[1]), entries };
}

export function ledgerHasSeen(ledger, point) {
  return (point.time !== null && point.time <= ledger.floor) || ledger.entries.some((entry) => entry.key === point.key);
}

export function recordInLedger(ledger, kind, point) {
  const entries = [...ledger.entries, { kind, ...point }].sort(compareRunPoints);
  const evicted = entries.splice(0, Math.max(0, entries.length - LEDGER_LIMIT));
  const floor = Math.max(ledger.floor, ...evicted.flatMap((entry) => (entry.time === null ? [] : [entry.time])));
  return { floor, entries };
}

export function withIncidentLedger(body, ledger) {
  const encoded = ledger.entries.map((entry) => `${entry.kind}:${entry.key}@${entry.time ?? "?"}`).join(",");
  const comment = `<!-- aster-automation-ledger: ${ledger.floor} | ${encoded} -->`;
  return LEDGER_PATTERN.test(body) ? body.replace(LEDGER_PATTERN, comment) : `${body}\n${comment}`;
}

export function renderIncidentBody({ fingerprint, workflowName, branch, runUrl, sha, failedJobs, occurrences = 1, recoveryStreak = 0, verificationStatus = "awaiting_verification", ledger = null }, config) {
  const target = config.incidents.recoverySuccesses;
  const rows = failedJobs.map((job) => `| ${escapeMarkdownCell(job.name)} | ${escapeMarkdownCell(failedStep(job))} | [logs](${job.htmlUrl || runUrl}) |`);
  const rendered = `${incidentMarker(fingerprint, config)}\n## CI failure\n\n| Field | Value |\n| --- | --- |\n| Workflow | ${escapeMarkdownCell(workflowName)} |\n| Branch | \`${escapeMarkdownCell(branch)}\` |\n| Commit | \`${escapeMarkdownCell(sha)}\` |\n| Latest run | [open run](${runUrl}) |\n| Occurrences | ${occurrences} |\n| Recovery streak | ${recoveryStreak} / ${target} |\n| Verification status | ${escapeMarkdownCell(verificationStatus)} |\n\n### Failed jobs\n\n| Job | Failed step | Details |\n| --- | --- | --- |\n${rows.join("\n")}\n\nThis issue is updated by trusted automation and closes after ${target} consecutive successful runs of the same workflow and branch.`;
  return ledger ? withIncidentLedger(rendered, ledger) : rendered;
}

export function parseIncidentState(body) {
  const occurrences = Number(body.match(/\| Occurrences \| (\d+) \|/)?.[1] || 0);
  const recoveryStreak = Number(body.match(/\| Recovery streak \| (\d+) \/ \d+ \|/)?.[1] || 0);
  const verificationStatus = body.match(/\| Verification status \| ([^|]+) \|/)?.[1]?.trim() || "awaiting_verification";
  // An incident written before the ledger existed only knows its latest run
  // link; seed it as a counted failure with an unknown completion time so the
  // first ledger write keeps it. The failing attempt is unknown, so the key
  // uses the sentinel attempt 0 ("some attempt of this run"); a failure of any
  // attempt of that run is treated as counted, while a successful rerun still
  // orders after it. `legacyFailureId` lets the caller resolve the real time.
  const legacyFailure = body.match(/\| Latest run \| \[open run\]\([^)]*\/runs\/(\d+)/)?.[1];
  const parsed = parseIncidentLedger(body);
  const ledger = parsed
    ?? { floor: -1, entries: legacyFailure ? [{ kind: "f", key: `${legacyFailure}.0`, time: null }] : [] };
  const legacyFailureId = !parsed && legacyFailure ? Number(legacyFailure) : undefined;
  const latestFailure = newestRunPoint(ledger.entries.filter((entry) => entry.kind === "f"));
  return { occurrences, recoveryStreak, verificationStatus, ledger, latestFailure, legacyFailureId };
}

export function isInfrastructureFailure(failedJobs) {
  const content = failedJobs.flatMap((job) => [job.name, ...((job.steps || []).map((step) => step.name))]).join(" ").toLowerCase();
  return /runner|docker availability|disk|network|timeout|rate limit|connection reset/.test(content);
}

export function incidentMatchesWorkflow(issueBody, workflowName, branch) {
  return issueBody?.includes(`| Workflow | ${escapeMarkdownCell(workflowName)} |`) &&
    issueBody?.includes(`| Branch | \`${escapeMarkdownCell(branch)}\` |`);
}
