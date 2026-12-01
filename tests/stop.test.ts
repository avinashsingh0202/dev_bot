import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { pullRequestNumberFromUrl } from "../src/clients/github.js";
import {
  clearQueueForTests,
  drainQueue,
  cancelQueuedLaunch,
  pendingRequestIdsForTests,
  seedQueuedRequestForTests,
} from "../src/queue.js";
import {
  clearStop,
  isStopRequested,
  launchBlocked,
  planCiFollowup,
  planCursorFinish,
  pullRequestToCloseOnStop,
  requestStop,
  resetStopsForTests,
  shouldHaltWork,
} from "../src/stop.js";

beforeEach(() => {
  resetStopsForTests();
  clearQueueForTests();
});

describe("shouldHaltWork", () => {
  it("halts when stop is requested even if the row still says running", () => {
    assert.equal(
      shouldHaltWork({ status: "agent_running", stopRequested: true }),
      true,
    );
    assert.equal(shouldHaltWork({ status: "pr_open", stopRequested: true }), true);
  });

  it("halts a request whose status already committed as stopped", () => {
    assert.equal(
      shouldHaltWork({ status: "stopped", stopRequested: false }),
      true,
    );
  });

  it("lets an active request continue", () => {
    assert.equal(
      shouldHaltWork({ status: "agent_running", stopRequested: false }),
      false,
    );
    assert.equal(
      shouldHaltWork({ status: "ci_failed", stopRequested: false }),
      false,
    );
  });
});

describe("launchBlocked", () => {
  it("blocks a queued launch as soon as stop is requested", () => {
    requestStop("req-1");
    assert.equal(isStopRequested("req-1"), true);
    assert.equal(launchBlocked("req-1", "received"), true);
    clearStop("req-1");
    assert.equal(launchBlocked("req-1", "received"), false);
    assert.equal(launchBlocked("req-1", "stopped"), true);
  });
});

describe("queue cancellation", () => {
  it("removes only the stopped request from the queue", () => {
    seedQueuedRequestForTests("keep");
    seedQueuedRequestForTests("drop");
    assert.equal(cancelQueuedLaunch("drop"), 1);
    assert.deepEqual(pendingRequestIdsForTests(), ["keep"]);
    assert.equal(cancelQueuedLaunch("missing"), 0);
    assert.deepEqual(pendingRequestIdsForTests(), ["keep"]);
  });

  it("does not launch queued work after stop", async () => {
    seedQueuedRequestForTests("req-stop", "received");
    seedQueuedRequestForTests("req-done", "stopped");
    requestStop("req-stop");
    await drainQueue();
    assert.deepEqual(pendingRequestIdsForTests(), []);
  });
});

describe("planCursorFinish", () => {
  const prUrl = "https://github.com/acme/widgets/pull/12";

  it("opens a PR when the agent finished and the request is still active", () => {
    assert.deepEqual(
      planCursorFinish({
        requestStatus: "agent_running",
        stopRequested: false,
        branchName: "devbot/abc",
      }),
      { action: "open_pr", branch: "devbot/abc" },
    );
  });

  it("does not open a PR when stop was requested before the row updated", () => {
    assert.deepEqual(
      planCursorFinish({
        requestStatus: "agent_running",
        stopRequested: true,
        prUrl,
        branchName: "devbot/abc",
      }),
      { action: "halt", closePrNumber: 12 },
    );
  });

  it("leaves a PR that was already accepted on the request", () => {
    assert.deepEqual(
      planCursorFinish({
        requestStatus: "stopped",
        stopRequested: false,
        recordedPrUrl: prUrl,
        prUrl,
        branchName: "devbot/abc",
      }),
      { action: "halt", closePrNumber: null },
    );
  });

  it("asks for clarification when an active agent finished with no branch", () => {
    assert.deepEqual(
      planCursorFinish({
        requestStatus: "agent_running",
        stopRequested: false,
        prUrl: "  ",
        branchName: "",
      }),
      { action: "clarify" },
    );
  });
});

describe("planCiFollowup", () => {
  it("does not retry CI after stop, even on the first failure", () => {
    assert.deepEqual(
      planCiFollowup({
        requestStatus: "pr_open",
        stopRequested: true,
        conclusion: "failure",
        ciAttempts: 0,
        maxRetries: 2,
      }),
      { action: "halt" },
    );
    assert.deepEqual(
      planCiFollowup({
        requestStatus: "stopped",
        stopRequested: false,
        conclusion: "success",
        ciAttempts: 0,
        maxRetries: 2,
      }),
      { action: "halt" },
    );
  });

  it("still retries CI for an active request under the max", () => {
    assert.deepEqual(
      planCiFollowup({
        requestStatus: "pr_open",
        stopRequested: false,
        conclusion: "failure",
        ciAttempts: 0,
        maxRetries: 2,
      }),
      { action: "retry", nextAttempts: 1 },
    );
  });

  it("gives up once an active request hits the max", () => {
    assert.deepEqual(
      planCiFollowup({
        requestStatus: "ci_failed",
        stopRequested: false,
        conclusion: "failure",
        ciAttempts: 2,
        maxRetries: 2,
      }),
      { action: "give_up", nextAttempts: 3 },
    );
  });

  it("records a green run and ignores conclusions that are not success or failure", () => {
    assert.deepEqual(
      planCiFollowup({
        requestStatus: "pr_open",
        stopRequested: false,
        conclusion: "success",
        ciAttempts: 0,
        maxRetries: 2,
      }),
      { action: "pass" },
    );
    assert.deepEqual(
      planCiFollowup({
        requestStatus: "pr_open",
        stopRequested: false,
        conclusion: "cancelled",
        ciAttempts: 0,
        maxRetries: 2,
      }),
      { action: "ignore" },
    );
  });
});

describe("pull request close target", () => {
  it("parses a pull number from a GitHub URL", () => {
    assert.equal(
      pullRequestNumberFromUrl("https://github.com/acme/widgets/pull/12"),
      12,
    );
    assert.equal(
      pullRequestNumberFromUrl("https://github.com/acme/widgets/pull/12/"),
      12,
    );
    assert.equal(pullRequestNumberFromUrl("https://github.com/acme/widgets"), null);
  });

  it("closes only an unrecorded PR observed after stop", () => {
    assert.equal(
      pullRequestToCloseOnStop({
        recordedPrUrl: null,
        observedPrUrl: "https://github.com/acme/widgets/pull/4",
      }),
      4,
    );
    assert.equal(
      pullRequestToCloseOnStop({
        recordedPrUrl: "https://github.com/acme/widgets/pull/4",
        observedPrUrl: "https://github.com/acme/widgets/pull/4",
      }),
      null,
    );
    assert.equal(
      pullRequestToCloseOnStop({ recordedPrUrl: null, observedPrUrl: "" }),
      null,
    );
  });
});
