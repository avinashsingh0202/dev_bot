/**
 * Inbound chat webhook (Isometrik-style payloads).
 * parseChatMessage() is the single adapter point for vendor field mapping —
 * see /cursor/stores/self/internal/isometrik-chat-mapping.md for the table.
 * Keep snake_case aliases so curl/examples and Phase 1 tests still work.
 */
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { loadConfig } from "../config.js";
import {
  createRequest,
  findRequestByThread,
  listReusableRequests,
  logEvent,
  updateRequest,
} from "../db.js";
import { postMessage } from "../clients/chat.js";
import { sendFollowup } from "../clients/cursor.js";
import { routeRelatedReport } from "../followup.js";
import { cancelQueuedLaunch, drainQueue, enqueueOrLaunch } from "../queue.js";
import {
  clearStop,
  commitStop,
  halted,
  requestStop,
  stopAgentQuiet,
} from "../stop.js";
import {
  pickRelatedRequest,
  RELATED_LOOKBACK_MS,
  REUSABLE_AGENT_STATUSES,
  stripFreshAgentPrefix,
  wantsFreshAgent,
} from "../related.js";

export interface ParsedChatMessage {
  messageId: string;
  /** parentMessageId when present; otherwise messageId (thread root). */
  threadId: string;
  channelId: string;
  senderId: string;
  senderName: string;
  text: string;
  /** e.g. chatMessageSent — informational; not required to process. */
  action: string | null;
}

const rawChatSchema = z
  .object({
    // Isometrik (primary)
    action: z.string().optional(),
    messageId: z.union([z.string(), z.number()]).optional(),
    conversationId: z.union([z.string(), z.number()]).optional(),
    parentMessageId: z.union([z.string(), z.number()]).nullable().optional(),
    senderId: z.union([z.string(), z.number()]).optional(),
    senderName: z.string().optional(),
    body: z.string().optional(),
    notificationBody: z.string().optional(),
    // Phase 1 / curl aliases (reuse)
    message_id: z.union([z.string(), z.number()]).optional(),
    id: z.union([z.string(), z.number()]).optional(),
    thread_id: z.union([z.string(), z.number()]).nullable().optional(),
    threadId: z.union([z.string(), z.number()]).nullable().optional(),
    channel_id: z.union([z.string(), z.number()]).optional(),
    channelId: z.union([z.string(), z.number()]).optional(),
    sender_id: z.union([z.string(), z.number()]).optional(),
    user_id: z.union([z.string(), z.number()]).optional(),
    sender_name: z.string().optional(),
    user_name: z.string().optional(),
    text: z.string().optional(),
    message: z.string().optional(),
  })
  .passthrough();

function asString(value: unknown): string | null {
  if (value == null || value === "") return null;
  return String(value);
}

/**
 * Normalize inbound chat JSON into a stable shape.
 * Isometrik first (body, conversationId, …); snake_case kept for curl reuse.
 */
export function parseChatMessage(body: unknown): ParsedChatMessage {
  const parsed = rawChatSchema.parse(body ?? {});

  const messageId =
    asString(parsed.messageId) ??
    asString(parsed.message_id) ??
    asString(parsed.id);

  const channelId =
    asString(parsed.conversationId) ??
    asString(parsed.channel_id) ??
    asString(parsed.channelId);

  const senderId =
    asString(parsed.senderId) ??
    asString(parsed.sender_id) ??
    asString(parsed.user_id);

  const senderName =
    parsed.senderName ??
    parsed.sender_name ??
    parsed.user_name ??
    "unknown";

  // Isometrik: body, then notificationBody; aliases for local curl fixtures
  const text =
    parsed.body ??
    parsed.notificationBody ??
    parsed.text ??
    parsed.message ??
    "";

  if (!messageId || !channelId || !senderId) {
    throw new Error(
      "chat message missing required fields (messageId/conversationId/senderId)",
    );
  }

  // Thread root = this message when parentMessageId is absent
  const threadId =
    asString(parsed.parentMessageId) ??
    asString(parsed.thread_id) ??
    asString(parsed.threadId) ??
    messageId;

  return {
    messageId,
    threadId,
    channelId,
    senderId,
    senderName,
    text: text.trim(),
    action: parsed.action ?? null,
  };
}

/**
 * New requests only: trimmed body must *start with* `@devbot` (case-insensitive).
 * Mid-message mentions do not trigger. Thread replies skip this check.
 */
export function startsWithDevbotMention(text: string): boolean {
  return /^@devbot\b/i.test(text.trim());
}

/** Strip leading `@devbot` (+ following space) for the agent prompt. */
export function stripDevbotPrefix(text: string): string {
  return text.trim().replace(/^@devbot\b\s*/i, "").trim();
}

function normalizeCommand(text: string): string {
  return text.trim().toLowerCase();
}

/**
 * POC allowlists from env (ALLOWED_USER_IDS / ALLOWED_CONVERSATION_IDS).
 * Empty set = unrestricted for that dimension. Bot self-messages always drop.
 * Pure helper — unit-tested; processChatMessage calls this before any reply.
 */
export function isChatAllowed(
  msg: Pick<ParsedChatMessage, "senderId" | "channelId">,
  config: {
    BOT_USER_ID: string;
    allowedUserIds: Set<string>;
    allowedConversationIds: Set<string>;
  },
): boolean {
  // BOT_USER_ID optional for POC — only filter self when set
  if (config.BOT_USER_ID && msg.senderId === config.BOT_USER_ID) return false;
  if (
    config.allowedUserIds.size > 0 &&
    !config.allowedUserIds.has(msg.senderId)
  ) {
    return false;
  }
  if (
    config.allowedConversationIds.size > 0 &&
    !config.allowedConversationIds.has(msg.channelId)
  ) {
    return false;
  }
  return true;
}

async function processChatMessage(msg: ParsedChatMessage): Promise<void> {
  const config = loadConfig();

  // Wrong sender / conversation → silent ignore (no chat reply)
  if (!isChatAllowed(msg, config)) return;

  // Reply in an existing request thread
  if (msg.threadId) {
    const existing = await findRequestByThread(msg.channelId, msg.threadId);
    if (existing) {
      const cmd = normalizeCommand(msg.text);
      if (cmd === "retry") {
        if (!existing.agent_id) {
          await postMessage(
            msg.channelId,
            msg.threadId,
            "No agent to retry yet",
          );
          return;
        }
        // Clear stop before the follow-up. A follow-up resumes a paused
        // agent, and a finish webhook in flight must be allowed to proceed.
        // If the resume fails, put the stop back so CI does not start fixing.
        clearStop(existing.id);
        await updateRequest(existing.id, { status: "agent_running" });
        try {
          await sendFollowup(
            existing.agent_id,
            `${msg.senderName} says: please retry the previous fix on the same branch`,
          );
        } catch (err) {
          requestStop(existing.id);
          await updateRequest(existing.id, { status: "stopped" });
          throw err;
        }
        const summary = "Retry requested — agent follow-up sent";
        await postMessage(msg.channelId, msg.threadId, summary);
        await logEvent({
          requestId: existing.id,
          type: "retry",
          source: "chat",
          summary,
        });
        return;
      }
      if (cmd === "stop") {
        // Flag first, synchronously, so an in-flight launch or webhook sees
        // the cancel before this function awaits the database or Cursor.
        requestStop(existing.id);
        const cancelledQueued = cancelQueuedLaunch(existing.id);
        await commitStop(existing);
        const summary = "Stopped";
        await postMessage(msg.channelId, msg.threadId, summary);
        await logEvent({
          requestId: existing.id,
          type: "stopped",
          source: "chat",
          summary,
          payload: { cancelledQueued },
        });
        await drainQueue();
        return;
      }
      if (cmd === "status") {
        const summary = [
          `Status: ${existing.status}`,
          existing.branch ? `Branch: ${existing.branch}` : null,
          existing.pr_url ? `PR: ${existing.pr_url}` : null,
          `CI attempts: ${existing.ci_attempts}`,
        ]
          .filter(Boolean)
          .join("\n");
        await postMessage(msg.channelId, msg.threadId, summary);
        await logEvent({
          requestId: existing.id,
          type: "status",
          source: "chat",
          summary,
        });
        return;
      }

      // Any other reply would resume a stopped agent. Retry is the way back.
      if (await halted(existing.id)) {
        await postMessage(
          msg.channelId,
          msg.threadId,
          "This request is stopped. Reply retry to run it again.",
        );
        return;
      }

      if (existing.agent_id) {
        await sendFollowup(
          existing.agent_id,
          `${msg.senderName} says: ${msg.text}`,
        );
        if (await halted(existing.id)) {
          await stopAgentQuiet(existing.agent_id);
          return;
        }
        await logEvent({
          requestId: existing.id,
          type: "followup",
          source: "chat",
          summary: `Forwarded thread reply from ${msg.senderName}`,
          payload: { text: msg.text },
        });
      }
      return;
    }
  }

  // New request only when trimmed body starts with @devbot (not every allowlisted msg)
  if (!startsWithDevbotMention(msg.text)) return;

  const rawPrompt = stripDevbotPrefix(msg.text) || msg.text;
  // `@devbot new …` always starts a fresh agent. Anything else that matches
  // an open bug is a follow-up on that agent (see src/related.ts).
  const forceNew = wantsFreshAgent(rawPrompt);
  const prompt = forceNew
    ? stripFreshAgentPrefix(rawPrompt) || rawPrompt
    : rawPrompt;
  const threadId = msg.threadId;

  if (!forceNew) {
    const open = await listReusableRequests({
      chatChannel: msg.channelId,
      repo: config.DEFAULT_REPO,
      since: new Date(Date.now() - RELATED_LOOKBACK_MS),
      statuses: REUSABLE_AGENT_STATUSES,
    });
    const match = pickRelatedRequest(prompt, open);
    const existing = match ? open.find((row) => row.id === match.id) : undefined;
    if (match && existing) {
      try {
        const outcome = await routeRelatedReport({
          request: existing,
          senderName: msg.senderName,
          text: prompt,
          replyChannel: msg.channelId,
          replyThread: threadId,
          reason: match.reason,
        });
        // A retired agent cannot take the follow-up; fall through and launch.
        if (outcome !== "agent_gone") return;
      } catch (err) {
        console.error(
          "[chat] related follow-up failed, starting a new agent",
          err,
        );
      }
    }
  }

  const request = await createRequest({
    chatChannel: msg.channelId,
    chatThread: threadId,
    requestedBy: msg.senderId,
    requestedByName: msg.senderName,
    prompt,
    repo: config.DEFAULT_REPO,
  });

  await postMessage(msg.channelId, threadId, "On it");
  await logEvent({
    requestId: request.id,
    type: "received",
    source: "chat",
    summary: "On it",
    payload: { prompt, sender: msg.senderName, action: msg.action },
  });

  await enqueueOrLaunch({
    request,
    senderName: msg.senderName,
    text: prompt,
  });
}

export function createChatRouter(): Router {
  const router = Router();

  router.post("/webhooks/chat", (req: Request, res: Response) => {
    // Always acknowledge quickly; process async. Bad payloads → 200 after log.
    let msg: ParsedChatMessage;
    try {
      msg = parseChatMessage(req.body);
    } catch (err) {
      console.error("[chat] bad payload", err);
      res.status(200).json({ ok: false, error: "bad_payload" });
      return;
    }

    res.status(200).json({ ok: true });

    void processChatMessage(msg).catch((err) => {
      console.error("[chat] async processing failed", err);
    });
  });

  return router;
}
