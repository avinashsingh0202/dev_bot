/**
 * Simple in-process queue: at most MAX_RUNNING agents at once.
 * Queued items post "Queued" then launch when a slot frees.
 * Reusable for Phase 2 if board-triggered launches share the same cap.
 *
 * This module only starts a new agent. A bug that matches an open request
 * must go through src/followup.ts (same agent, no second launch).
 *
 * `stop` removes a queued item and launchBlocked/halted keep a launch that
 * already left the queue from marking the request running again.
 */
import {
  attachAgent,
  countRunningAgents,
  logEvent,
  updateRequest,
  type RequestRow,
} from "./db.js";
import { launchAgent, buildAgentPrompt } from "./clients/cursor.js";
import { postMessage } from "./clients/chat.js";
import {
  halted,
  isStopRequested,
  launchBlocked,
  stopAgentQuiet,
} from "./stop.js";

const MAX_RUNNING = 3;

interface QueueItem {
  request: RequestRow;
  senderName: string;
  text: string;
}

const pending: QueueItem[] = [];
let draining = false;

export async function enqueueOrLaunch(item: QueueItem): Promise<void> {
  if (launchBlocked(item.request.id, item.request.status)) return;
  if (await halted(item.request.id)) return;

  const running = await countRunningAgents();
  if (launchBlocked(item.request.id, item.request.status)) return;
  if (await halted(item.request.id)) return;

  if (running >= MAX_RUNNING) {
    pending.push(item);
    // Stop can land between the check above and this push.
    if (
      launchBlocked(item.request.id, item.request.status) ||
      (await halted(item.request.id))
    ) {
      cancelQueuedLaunch(item.request.id);
      return;
    }
    await postMessage(
      item.request.chat_channel,
      item.request.chat_thread,
      "Queued",
    );
    if (isStopRequested(item.request.id)) {
      cancelQueuedLaunch(item.request.id);
      return;
    }
    await logEvent({
      requestId: item.request.id,
      type: "queued",
      source: "devbot",
      summary: "Queued — waiting for an agent slot",
    });
    return;
  }
  await startAgent(item);
}

async function startAgent(item: QueueItem): Promise<void> {
  if (launchBlocked(item.request.id, item.request.status)) return;
  if (await halted(item.request.id)) return;

  const branch =
    item.request.branch ?? `devbot/${item.request.id.slice(0, 8)}`;
  const promptText = buildAgentPrompt(item.senderName, item.text);

  const launched = await launchAgent({ promptText, branchName: branch });

  // Stop during launch: keep the agent id so a late webhook can see the row,
  // then pause the agent. Do not flip status back to agent_running.
  if (
    launchBlocked(item.request.id, item.request.status) ||
    (await halted(item.request.id))
  ) {
    await abandonLaunch(item.request.id, launched.id, branch);
    return;
  }

  const running = await updateRequest(
    item.request.id,
    {
      agent_id: launched.id,
      branch,
      status: "agent_running",
    },
    { ifNotStopped: true },
  );
  if (
    !running ||
    launchBlocked(item.request.id, running.status) ||
    (await halted(item.request.id))
  ) {
    await abandonLaunch(item.request.id, launched.id, branch);
    return;
  }

  const agentUrl = launched.target?.url;
  const msg = agentUrl
    ? `Agent started on branch ${branch}: ${agentUrl}`
    : `Agent started on branch ${branch}`;
  await postMessage(item.request.chat_channel, item.request.chat_thread, msg);
  await logEvent({
    requestId: item.request.id,
    type: "agent_started",
    source: "devbot",
    summary: msg,
    payload: { agentId: launched.id, branch, url: agentUrl },
  });
}

async function abandonLaunch(
  requestId: string,
  agentId: string,
  branch: string,
): Promise<void> {
  try {
    await attachAgent(requestId, agentId, branch);
  } catch (err) {
    console.error(`[queue] failed to record agent ${agentId} after stop`, err);
  }
  await stopAgentQuiet(agentId);
}

/**
 * Remove a request that is waiting for a slot.
 * Returns how many queued items were dropped. An in-flight startAgent is
 * not in this list; it watches the stop flag and abandons the launch.
 */
export function cancelQueuedLaunch(requestId: string): number {
  let removed = 0;
  for (let i = pending.length - 1; i >= 0; i--) {
    if (pending[i].request.id === requestId) {
      pending.splice(i, 1);
      removed++;
    }
  }
  return removed;
}

/** Call after an agent leaves agent_running so queued work can proceed. */
export async function drainQueue(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    while (pending.length > 0) {
      const head = pending[0];
      if (!head) break;
      // Skip before any DB call so a stopped queue cannot launch.
      if (launchBlocked(head.request.id, head.request.status)) {
        if (pending[0] === head) pending.shift();
        continue;
      }

      const running = await countRunningAgents();
      if (running >= MAX_RUNNING) break;
      // Stop may have removed the head while the count was in flight.
      if (pending[0] !== head) continue;
      pending.shift();
      if (launchBlocked(head.request.id, head.request.status)) continue;
      if (await halted(head.request.id)) continue;

      try {
        await startAgent(head);
      } catch (err) {
        if (await halted(head.request.id)) continue;
        console.error("[queue] failed to start queued agent", err);
        const updated = await updateRequest(
          head.request.id,
          { status: "agent_error" },
          { ifNotStopped: true },
        );
        if (!updated) continue;
        const summary = `Failed to start agent: ${String(err)}`;
        await postMessage(
          head.request.chat_channel,
          head.request.chat_thread,
          summary,
        );
        await logEvent({
          requestId: head.request.id,
          type: "agent_error",
          source: "devbot",
          summary,
        });
      }
    }
  } finally {
    draining = false;
  }
}

/** Test helper */
export function clearQueueForTests(): void {
  pending.length = 0;
  draining = false;
}

/** Test helper. The object is only inspected for id and status. */
export function seedQueuedRequestForTests(
  requestId: string,
  status: RequestRow["status"] = "received",
): void {
  pending.push({
    request: { id: requestId, status } as RequestRow,
    senderName: "Ada",
    text: "fix the login",
  });
}

/** Test helper */
export function pendingRequestIdsForTests(): string[] {
  return pending.map((item) => item.request.id);
}
