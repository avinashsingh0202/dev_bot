/**
 * Cooperative cancellation for a chat `stop` command.
 *
 * Setting status to "stopped" is not enough. A launch can already be in
 * flight, a request can be sitting in the in-process queue, and a Cursor
 * FINISHED or GitHub CI webhook can arrive later and open a PR or resume
 * the agent. Stop therefore does three things:
 *
 * 1. A process-local flag, set synchronously before any await, so work that
 *    has not written the row yet still sees the cancel.
 * 2. The durable status on the request, so a later webhook (including after
 *    a restart, when the flag is gone) refuses to launch, follow up, or
 *    open a PR.
 * 3. A Cursor stop call for the agent id, once one exists. A follow-up
 *    would resume a stopped agent, so every send is checked again and the
 *    agent is stopped a second time if the request was cancelled mid-call.
 */
import { decideCiRetry, planFinishedPullRequest, pullRequestNumberFromUrl } from "./clients/github.js";
import { stopAgent } from "./clients/cursor.js";
import {
  deletePendingFollowups,
  getRequestById,
  updateRequest,
} from "./db.js";

const stopRequested = new Set<string>();

/** Call synchronously at the start of the stop command, before any await. */
export function requestStop(requestId: string): void {
  stopRequested.add(requestId);
}

/** Explicit retry is the only way to resume a stopped request. */
export function clearStop(requestId: string): void {
  stopRequested.delete(requestId);
}

export function isStopRequested(requestId: string): boolean {
  return stopRequested.has(requestId);
}

export function resetStopsForTests(): void {
  stopRequested.clear();
}

export function shouldHaltWork(input: {
  status: string | null | undefined;
  stopRequested: boolean;
}): boolean {
  return input.stopRequested || input.status === "stopped";
}

/**
 * True when this request must not launch, follow up, open a PR, or retry CI.
 * Checks the in-memory flag and the database so a stop that already committed
 * on this process, or on another one, is visible.
 */
export async function halted(requestId: string): Promise<boolean> {
  if (stopRequested.has(requestId)) return true;
  const row = await getRequestById(requestId);
  if (stopRequested.has(requestId)) return true;
  return !row || row.status === "stopped";
}

/** Sync check used before starting a queued launch. */
export function launchBlocked(requestId: string, status: string): boolean {
  return shouldHaltWork({
    status,
    stopRequested: stopRequested.has(requestId),
  });
}

export type CursorFinishPlan =
  | { action: "halt"; closePrNumber: number | null }
  | { action: "record_pr"; prUrl: string }
  | { action: "open_pr"; branch: string }
  | { action: "clarify" };

/**
 * What a Cursor FINISHED webhook should do.
 * A stop closes a pull request this finish would publish for the first time
 * (Cursor auto-create, or our own ensurePullRequest). A PR already stored on
 * the request is left for a human.
 */
export function planCursorFinish(input: {
  requestStatus: string;
  stopRequested: boolean;
  recordedPrUrl?: string | null;
  prUrl?: string | null;
  branchName?: string | null;
}): CursorFinishPlan {
  if (
    shouldHaltWork({
      status: input.requestStatus,
      stopRequested: input.stopRequested,
    })
  ) {
    return {
      action: "halt",
      closePrNumber: pullRequestToCloseOnStop({
        recordedPrUrl: input.recordedPrUrl,
        observedPrUrl: input.prUrl,
      }),
    };
  }
  return planFinishedPullRequest({
    prUrl: input.prUrl,
    branchName: input.branchName,
  });
}

/** PR number to close when stop wins before we have accepted a PR, or null. */
export function pullRequestToCloseOnStop(input: {
  recordedPrUrl?: string | null;
  observedPrUrl?: string | null;
}): number | null {
  if (input.recordedPrUrl?.trim()) return null;
  const observed = input.observedPrUrl?.trim() ?? "";
  if (!observed) return null;
  return pullRequestNumberFromUrl(observed);
}

export type CiFollowupPlan =
  | { action: "halt" }
  | { action: "ignore" }
  | { action: "pass" }
  | { action: "retry"; nextAttempts: number }
  | { action: "give_up"; nextAttempts: number };

/** What a completed workflow_run should do. Stopped requests never resume CI. */
export function planCiFollowup(input: {
  requestStatus: string;
  stopRequested: boolean;
  conclusion: string | null | undefined;
  ciAttempts: number;
  maxRetries: number;
}): CiFollowupPlan {
  if (
    shouldHaltWork({
      status: input.requestStatus,
      stopRequested: input.stopRequested,
    })
  ) {
    return { action: "halt" };
  }
  if (input.conclusion === "success") return { action: "pass" };
  if (input.conclusion === "failure") {
    const decision = decideCiRetry({
      ciAttempts: input.ciAttempts,
      maxRetries: input.maxRetries,
    });
    return decision.shouldRetry
      ? { action: "retry", nextAttempts: decision.nextAttempts }
      : { action: "give_up", nextAttempts: decision.nextAttempts };
  }
  return { action: "ignore" };
}

/**
 * Persist stop, drop related reports waiting on this agent, and pause the
 * Cursor agent. The agent id can appear while this is in flight (launch
 * returned after the flag was set); re-read and stop that id too.
 */
export async function commitStop(request: {
  id: string;
  agent_id: string | null;
}): Promise<void> {
  await updateRequest(request.id, { status: "stopped" });
  await deletePendingFollowups(request.id);
  await stopAttachedAgent(request.id, request.agent_id);
}

async function stopAttachedAgent(
  requestId: string,
  knownAgentId: string | null,
): Promise<void> {
  const fresh = await getRequestById(requestId);
  const agentId = fresh?.agent_id ?? knownAgentId;
  if (agentId) await stopAgentQuiet(agentId);
  const after = await getRequestById(requestId);
  if (after?.agent_id && after.agent_id !== agentId) {
    await stopAgentQuiet(after.agent_id);
  }
}

/** Cursor stop is best-effort. Local halt flags still block PRs and CI retries. */
export async function stopAgentQuiet(agentId: string): Promise<void> {
  try {
    await stopAgent(agentId);
  } catch (err) {
    console.error(`[stop] failed to stop agent ${agentId}`, err);
  }
}
