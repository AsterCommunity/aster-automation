import assert from "node:assert/strict";
import test from "node:test";

import { EMPTY_BASELINE, decodeIncidentRecord, deriveIncident, encodeIncidentRecord, failureDetailsFromBody, readIncidentLog } from "../src/incident-log.ts";
import type { FailureDetails, IncidentEvent, IncidentRecord } from "../src/incident-log.ts";
import { BOT, earlierReleaseBody } from "./incident-store.ts";

const details: FailureDetails = { runUrl: "https://example.test/runs/1", sha: "abc", failedJobs: [], infrastructure: false };
const failure = (id: number, time: number): IncidentEvent => ({ kind: "failure", point: { key: `${id}.1`, time }, details: { ...details, runUrl: `https://example.test/runs/${id}` } });
const success = (id: number, time: number): IncidentEvent => ({ kind: "success", point: { key: `${id}.1`, time } });
const reset = (id: number, time: number): IncidentEvent => ({ kind: "reset", point: { key: `${id}.1`, time } });
const logged = (...events: IncidentEvent[]) => events.map((event, index) => ({ id: index + 1, event }));

test("state records round-trip and cannot close their hidden comment", () => {
  const record: IncidentRecord = {
    kind: "failure",
    point: { key: "500.2", time: 1764460800 },
    details: { runUrl: null, sha: "abc", failedJobs: [{ name: "evil --> <b>job</b>", failedStep: "step | x", url: null }], infrastructure: true },
  };
  const body = encodeIncidentRecord(record, "note");
  assert.equal(body.indexOf("-->"), body.lastIndexOf("-->"), "only the marker closes the comment");
  assert.deepEqual(decodeIncidentRecord(body), record);
  const baseline: IncidentRecord = { kind: "baseline", baseline: { ...EMPTY_BASELINE, ledger: { floor: 5, entries: [{ kind: "f", key: "7.0", time: null }] }, latest: details } };
  assert.deepEqual(decodeIncidentRecord(encodeIncidentRecord(baseline, "note")), baseline);
});

test("malformed state records are skipped", () => {
  for (const payload of ["{", "{\"v\":2,\"kind\":\"success\",\"run\":\"1.1\",\"time\":1}", "{\"v\":1,\"kind\":\"success\",\"run\":\"1\",\"time\":1}", "{\"v\":1,\"kind\":\"other\"}"]) {
    assert.equal(decodeIncidentRecord(`<!-- aster-automation-incident-record ${payload} -->`), null, payload);
  }
});

test("the log is ordered by comment id, trusts only bots and keeps the first baseline", () => {
  const first = { ...EMPTY_BASELINE, occurrences: 4 };
  const comments = [
    { id: 30, body: encodeIncidentRecord(success(3, 30), ""), user: BOT },
    { id: 10, body: encodeIncidentRecord({ kind: "baseline", baseline: first }, ""), user: BOT },
    { id: 20, body: encodeIncidentRecord({ kind: "baseline", baseline: { ...first, occurrences: 9 } }, ""), user: BOT },
    { id: 25, body: encodeIncidentRecord(success(4, 40), ""), user: { login: "someone", type: "User" } },
    { id: 26, body: "a discussion comment", user: { login: "someone", type: "User" } },
  ];
  const log = readIncidentLog(comments);
  assert.equal(log.baseline?.occurrences, 4);
  assert.deepEqual(log.ids, [10, 20, 30]);
  assert.deepEqual(log.events.map((entry) => entry.event.point.key), ["3.1"]);
});

test("replay counts failures once and only lets newer failures restart recovery", () => {
  const state = deriveIncident(EMPTY_BASELINE, logged(failure(1, 100), success(2, 200), failure(0, 50), failure(1, 100)), 2);
  assert.equal(state.occurrences, 2);
  assert.equal(state.recoveryStreak, 1, "the late failure keeps recovery");
  assert.equal(state.latest?.runUrl, "https://example.test/runs/1", "and keeps the latest failure");
  assert.equal(state.open, true);
  assert.equal(state.lastTransition, 1);
});

test("replay closes on the streak and reopens on a newer failure", () => {
  const closed = deriveIncident(EMPTY_BASELINE, logged(failure(1, 100), success(2, 200), success(3, 300), success(4, 50)), 2);
  assert.deepEqual([closed.open, closed.recoveryStreak, closed.verificationStatus, closed.lastTransition], [false, 2, "recovered", 3]);
  const reopened = deriveIncident(EMPTY_BASELINE, logged(failure(1, 100), success(2, 200), success(3, 300), failure(5, 400)), 2);
  assert.deepEqual([reopened.open, reopened.recoveryStreak, reopened.occurrences, reopened.lastTransition], [true, 0, 2, 4]);
});

test("replay applies a reset once, only to a recovery in progress after the counted runs", () => {
  const events = logged(failure(1, 100), success(2, 200), reset(9, 150), reset(8, 250), success(3, 300), reset(8, 250));
  const state = deriveIncident(EMPTY_BASELINE, events, 3);
  assert.equal(state.recoveryStreak, 1, "the older reset is ignored, the newer applies once");
  assert.deepEqual(state.resets, ["8.1"]);
});

test("the newest failure is read back from a body an earlier release wrote", () => {
  const body = earlierReleaseBody({
    fingerprint: "f",
    runUrl: "https://example.test/actions/runs/500",
    sha: "deadbeef",
    jobs: [
      { name: "a \\| b", step: "Run tests", url: "https://example.test/job" },
      { name: "Lint", step: "See job log", url: "https://example.test/actions/runs/500" },
    ],
  });
  assert.deepEqual(failureDetailsFromBody(body, true), {
    runUrl: "https://example.test/actions/runs/500",
    sha: "deadbeef",
    failedJobs: [
      { name: "a | b", failedStep: "Run tests", url: "https://example.test/job" },
      { name: "Lint", failedStep: "See job log", url: null },
    ],
    infrastructure: true,
  });
  assert.equal(failureDetailsFromBody("no table", false), null);
  const tricky = earlierReleaseBody({ fingerprint: "f", runUrl: "https://example.test/actions/runs/1", jobs: [{ name: "build ### Failed jobs on linux", step: "Build", url: "https://example.test/job" }] });
  assert.deepEqual(failureDetailsFromBody(tricky, false)?.failedJobs.map((job) => job.name), ["build ### Failed jobs on linux"]);
});
