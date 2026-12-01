/**
 * Cursor Cloud Agents webhook (raw body + HMAC signature).
 */
import express, { Router, type Request, type Response } from "express";
import { loadConfig } from "../config.js";
import {
  claimWebhookDelivery,
  deletePendingFollowups,
  findRequestByAgentId,
  getRequestById,
  logEvent,
  updateRequest,
  type RequestRow,
} from "../db.js";
import { postMessage } from "../clients/chat.js";
import {
  closePullRequest,
  ensurePullRequest,
  pullRequestBody,
  pullRequestNumberFromUrl,
  pullRequestTitle,
} from "../clients/github.js";
import { verifyCursorSignature } from "../verify.js";
import { flushPendingFollowups } from "../followup.js";
import { drainQueue } from "../queue.js";
import {
  halted,
  isStopRequested,
  planCursorFinish,
  shouldHaltWork,
  type CursorFinishPlan,
} from "../stop.js";

interface CursorWebhookBody {
  id?: string;
  status?: string;
  event?: string;
  target?: {
    url?: string;
    branchName?: string;
    prUrl?: string;
  };
  summary?: string;
  error?: string | { message?: string };
}

function extractErrorMessage(body: CursorWebhookBody): string {
  if (typeof body.error === "string") return body.error;
  if (body.error && typeof body.error === "object" && body.error.message) {
    return body.error.message;
  }
  return "unknown error";
}

async function handleStatusChange(body: CursorWebhookBody): Promise<void> {
  const agentId = body.id;
  if (!agentId) {
    console.warn("[cursor] statusChange missing agent id");
    return;
  }

  const request = await findRequestByAgentId(agentId);
  if (!request) {
    console.warn(`[cursor] no request for agent ${agentId}`);
    return;
  }

  const status = (body.status ?? "").toUpperCase();
  if (status !== "FINISHED" && status !== "ERROR") return;

  const plan = await refreshFinishPlan(request, body);
  if (plan.action === "halt") {
    await finishBecauseStopped(request, plan.closePrNumber, body);
    return;
  }

  if (status === "ERROR") {
    await handleAgentError(request, body);
    return;
  }

  await handleFinished(request, body);
}

async function refreshFinishPlan(
  request: RequestRow,
  body: CursorWebhookBody,
): Promise<CursorFinishPlan> {
  const fresh = (await getRequestById(request.id)) ?? request;
  const branch = body.target?.branchName ?? fresh.branch ?? request.branch ?? "";
  return planCursorFinish({
    requestStatus: fresh.status,
    stopRequested: isStopRequested(fresh.id),
    recordedPrUrl: fresh.pr_url,
    prUrl: body.target?.prUrl,
    branchName: branch,
  });
}

/**
 * Finish or error webhook after stop. Do not open or announce a PR and do
 * not flush follow-ups (that would resume the agent). Close a PR this
 * finish would have published for the first time.
 */
async function finishBecauseStopped(
  request: RequestRow,
  closePrNumber: number | null,
  body: CursorWebhookBody,
): Promise<void> {
  const fresh = (await getRequestById(request.id)) ?? request;
  // Retry clears the stop and marks the request running again. Do not close
  // a PR or drop follow-ups once that has happened.
  if (
    !shouldHaltWork({
      status: fresh.status,
      stopRequested: isStopRequested(fresh.id),
    })
  ) {
    await drainQueue();
    return;
  }
  let summary = "Ignored agent update because the request was stopped";
  if (closePrNumber != null && !fresh.pr_url) {
    try {
      await closePullRequest(closePrNumber);
      summary = `Closed pull request #${closePrNumber} because the request was stopped`;
    } catch (err) {
      console.error(
        `[cursor] failed to close PR #${closePrNumber} after stop`,
        err,
      );
      summary = `Request is stopped, but closing pull request #${closePrNumber} failed`;
    }
  }

  try {
    await deletePendingFollowups(request.id);
    await logEvent({
      requestId: request.id,
      type: "ignored_stopped",
      source: "cursor",
      summary,
      payload: body,
    });
  } finally {
    await drainQueue();
  }
}

async function handleFinished(
  request: RequestRow,
  body: CursorWebhookBody,
): Promise<void> {
  const summary = body.summary?.trim() || "";
  const branch = body.target?.branchName ?? request.branch ?? "";

  let plan = await refreshFinishPlan(request, body);
  if (plan.action === "halt") {
    await finishBecauseStopped(request, plan.closePrNumber, body);
    return;
  }

  let prUrl = plan.action === "record_pr" ? plan.prUrl : "";
  let prNumber: number | null = null;

  if (plan.action === "open_pr") {
    const head = plan.branch;
    try {
      const opened = await ensurePullRequest({
        head,
        base: loadConfig().DEFAULT_REF,
        title: pullRequestTitle(request.prompt),
        body: pullRequestBody({
          prompt: request.prompt,
          summary,
          agentUrl: body.target?.url,
        }),
      });
      const afterOpen = await refreshFinishPlan(request, body);
      if (afterOpen.action === "halt") {
        await finishBecauseStopped(
          request,
          opened.ok ? opened.number : afterOpen.closePrNumber,
          body,
        );
        return;
      }
      if (opened.ok) {
        prUrl = opened.htmlUrl;
        prNumber = opened.number;
        console.log(
          `[cursor] ${opened.created ? "opened" : "found"} PR ${prUrl}`,
        );
      } else if (opened.reason === "github_error") {
        await markFinishError(
          request,
          branch,
          `Agent finished on ${head} but opening the PR failed: ${opened.detail}`,
          body,
        );
        return;
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      await markFinishError(
        request,
        branch,
        `Agent finished on ${head} but opening the PR failed: ${detail}`,
        body,
      );
      return;
    }
  }

  plan = await refreshFinishPlan(request, body);
  if (plan.action === "halt") {
    await finishBecauseStopped(
      request,
      prNumber ?? plan.closePrNumber,
      body,
    );
    return;
  }

  if (prUrl) {
    const updated = await updateRequest(
      request.id,
      {
        status: "pr_open",
        pr_url: prUrl,
        ...(prNumber != null ? { pr_number: prNumber } : {}),
        ...(branch ? { branch } : {}),
      },
      { ifNotStopped: true },
    );
    if (!updated) {
      await finishBecauseStopped(
        request,
        prNumber ?? pullRequestNumberFromUrl(prUrl),
        body,
      );
      return;
    }
    const msg = summary
      ? `PR opened: ${prUrl}\nSummary: ${summary}`
      : `PR opened: ${prUrl}`;
    await postMessage(request.chat_channel, request.chat_thread, msg);
    await logEvent({
      requestId: request.id,
      type: "pr_open",
      source: "cursor",
      summary: msg,
      payload: body,
    });
    await releaseAgent(updated);
    return;
  }

  // FINISHED with no branch, or a branch that has no commits against base.
  const updated = await updateRequest(
    request.id,
    { status: "agent_error" },
    { ifNotStopped: true },
  );
  if (!updated) {
    await finishBecauseStopped(request, null, body);
    return;
  }
  const msg = `${summary || "(no summary)"}\nPlease clarify what you need — reply in this thread.`;
  await postMessage(request.chat_channel, request.chat_thread, msg);
  await logEvent({
    requestId: request.id,
    type: "needs_clarification",
    source: "cursor",
    summary: msg,
    payload: body,
  });
  await releaseAgent(updated);
}

async function handleAgentError(
  request: RequestRow,
  body: CursorWebhookBody,
): Promise<void> {
  if (await halted(request.id)) {
    const plan = await refreshFinishPlan(request, body);
    await finishBecauseStopped(
      request,
      plan.action === "halt" ? plan.closePrNumber : null,
      body,
    );
    return;
  }

  const errMsg = extractErrorMessage(body);
  const updated = await updateRequest(
    request.id,
    { status: "agent_error" },
    { ifNotStopped: true },
  );
  if (!updated) {
    await finishBecauseStopped(request, null, body);
    return;
  }
  const msg = `Agent error: ${errMsg}\nReply retry to try again.`;
  await postMessage(request.chat_channel, request.chat_thread, msg);
  await logEvent({
    requestId: request.id,
    type: "agent_error",
    source: "cursor",
    summary: msg,
    payload: body,
  });
  await releaseAgent(updated);
}

async function markFinishError(
  request: RequestRow,
  branch: string,
  msg: string,
  body: CursorWebhookBody,
): Promise<void> {
  if (await halted(request.id)) {
    await finishBecauseStopped(request, null, body);
    return;
  }
  const updated = await updateRequest(
    request.id,
    {
      status: "agent_error",
      branch: branch || request.branch,
    },
    { ifNotStopped: true },
  );
  if (!updated) {
    await finishBecauseStopped(request, null, body);
    return;
  }
  await postMessage(request.chat_channel, request.chat_thread, msg);
  await logEvent({
    requestId: request.id,
    type: "agent_error",
    source: "cursor",
    summary: msg,
    payload: body,
  });
  await releaseAgent(updated);
}

/**
 * Related reports that arrived while this agent was busy stay on it
 * (one follow-up). Then let the launch queue fill a free slot.
 * A stop that landed while we were opening the PR drops those reports
 * instead of resuming the agent.
 */
async function releaseAgent(request: RequestRow): Promise<void> {
  if (await halted(request.id)) {
    await deletePendingFollowups(request.id);
  } else {
    await flushPendingFollowups(request);
  }
  await drainQueue();
}

export function createCursorRouter(): Router {
  const router = Router();

  // express.raw so HMAC sees exact bytes (see build spec).
  router.post(
    "/webhooks/cursor",
    express.raw({ type: "application/json" }),
    async (req: Request, res: Response): Promise<void> => {
      try {
        const config = loadConfig();
        const rawBody = Buffer.isBuffer(req.body)
          ? req.body
          : Buffer.from(typeof req.body === "string" ? req.body : "");

        const signature = req.header("X-Webhook-Signature") ?? undefined;
        if (
          !verifyCursorSignature(
            rawBody,
            signature,
            config.CURSOR_WEBHOOK_SECRET,
          )
        ) {
          res.status(401).json({ ok: false, error: "invalid_signature" });
          return;
        }

        const deliveryId = req.header("X-Webhook-ID");
        if (deliveryId) {
          const isNew = await claimWebhookDelivery(`cursor:${deliveryId}`);
          if (!isNew) {
            res.status(200).json({ ok: true, deduped: true });
            return;
          }
        }

        let body: CursorWebhookBody;
        try {
          body = JSON.parse(rawBody.toString("utf8")) as CursorWebhookBody;
        } catch {
          console.error("[cursor] invalid JSON body");
          res.status(200).json({ ok: false, error: "bad_json" });
          return;
        }

        const event = body.event ?? "statusChange";
        if (event === "statusChange") {
          await handleStatusChange(body);
        }

        res.status(200).json({ ok: true });
      } catch (err) {
        console.error("[cursor] webhook handler error", err);
        res.status(200).json({ ok: false, error: "handler_error" });
      }
    },
  );

  return router;
}
