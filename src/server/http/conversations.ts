import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, ConversationRecord, Cursor, EntryRecord } from "@earendil-works/pi-durable";
import type { Context, Hono } from "hono";
import { type SSEMessage, streamSSE } from "hono/streaming";
import type { App } from "../app.ts";
import { textOf, toUiEntries } from "../../core/stream/ui-entries.ts";

const ctx = BACKGROUND_CONTEXT;

/** Longest message `content`, in characters. */
export const MAX_CONTENT_CHARS = 16_000;

/** A non-empty message `content` of at most `MAX_CONTENT_CHARS`; 400 otherwise. */
export function checkContent(content: unknown): string {
  if (typeof content !== "string" || content.trim() === "") throw new HttpError(400, "content must be a non-empty string");
  if (content.length > MAX_CONTENT_CHARS) throw new HttpError(400, `content is longer than ${MAX_CONTENT_CHARS} characters`);
  return content;
}

/** Heartbeat comment interval, so proxies keep idle SSE connections open. */
const HEARTBEAT_MS = 25_000;

export class HttpError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

/** 409 unless the agent has a model to run on. */
export function requireModel(app: App): void {
  if (!app.agent.hasModel()) throw new HttpError(409, "Chưa cấu hình model. Vào dashboard, tab Models để thêm.");
}

/** Parse a JSON object body; 400 on anything else. */
export async function jsonBody(c: Context): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new HttpError(400, "body must be JSON");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "body must be a JSON object");
  return body as Record<string, unknown>;
}

/** Every entry of the conversation's fork-aware history, oldest first. */
export async function allEntries(conversation: Conversation): Promise<EntryRecord[]> {
  const out: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await conversation.entries({ order: "ascending" }, 500, cursor, ctx);
    out.push(...page.items);
    cursor = page.next;
  } while (cursor !== undefined);
  return out;
}

/** Ownerless conversations (subagents' task-owned ones are left out), root first, then by ID. */
async function listConversations(app: App): Promise<{ id: string }[]> {
  const root = await app.agent.conversation();
  const records: ConversationRecord[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await app.agent.storage.scanConversations({}, 500, cursor, ctx);
    records.push(...page.items);
    cursor = page.next;
  } while (cursor !== undefined);
  const others = records
    .filter((r) => r.owner === undefined && r.id !== root.id)
    .map((r) => Number(r.id))
    .sort((a, b) => a - b);
  return [{ id: String(root.id) }, ...others.map((id) => ({ id: String(id) }))];
}

export type SubmitResult =
  | { status: 202; body: { submissionId: string } }
  | { status: 200; body: { submissionId: string; status: string; answer: string | null; reason?: string } };

export async function submitInput(
  conversation: Conversation,
  content: string,
  opts: { requestId?: string; wait?: boolean } = {},
): Promise<SubmitResult> {
  const submission = await conversation.submit(
    opts.requestId === undefined ? { type: "input", content } : { type: "input", content, requestId: opts.requestId },
    ctx,
  );
  const submissionId = String(submission.id);
  if (!opts.wait) return { status: 202, body: { submissionId } };
  const settled = await submission.wait(ctx);
  const outcome = settled as unknown as { status: string; answer?: EntryRecord["id"]; reason?: string };
  if (outcome.status !== "done" || outcome.answer === undefined) {
    return {
      status: 200,
      body: { submissionId, status: outcome.status, answer: null, reason: outcome.reason ?? "unknown" },
    };
  }
  const page = await conversation.entries({ minEntryId: outcome.answer, maxEntryId: outcome.answer }, 1, undefined, ctx);
  const message = page.items[0]?.model?.find((m) => m.role === "assistant");
  return { status: 200, body: { submissionId, status: "done", answer: textOf(message?.content) } };
}

/** Where a reconnecting client resumes: `Last-Event-ID`, then `?lastEventId=`, then `?from=`; the first present. */
export function resumePoint(c: Context): string | undefined {
  for (const v of [c.req.header("last-event-id"), c.req.query("lastEventId"), c.req.query("from")]) {
    if (v !== undefined && v !== "") return v;
  }
  return undefined;
}

/**
 * Stream a conversation's live events as SSE; it also ends at once when `signal` aborts (nothing more is written). `onDone` runs when the stream ends. `extra` may add its own events (presence) and returns its cleanup; it also gets `end`, which finishes the stream after what is already written (nothing is written after it).
 * Resolves when the client disconnects.
 */
export function liveStream(
  c: Context,
  app: App,
  conversationId: string,
  extra?: (write: (msg: SSEMessage) => void, end: () => void) => () => void,
  signal?: AbortSignal,
  onDone?: () => void,
): Response {
  const from = resumePoint(c);
  c.header("Cache-Control", "no-cache, no-transform");
  c.header("X-Accel-Buffering", "no");
  return streamSSE(c, async (stream) => {
    let queue: Promise<void> = Promise.resolve();
    let finishing = false;
    let finish!: () => void;
    const write = (msg: SSEMessage) => {
      if (finishing || stream.aborted || stream.closed || signal?.aborted) return;
      queue = queue
        .then(() => (signal?.aborted ? undefined : stream.writeSSE(msg)))
        .catch(() => undefined);
    };
    const closed = new Promise<void>((resolve) => {
      finish = resolve;
      stream.onAbort(resolve);
      if (signal?.aborted) resolve();
      else signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    const end = () => {
      finishing = true;
      queue = queue.then(() => finish());
    };
    const cleanups: (() => void)[] = [];
    try {
      cleanups.push(
        await app.agent.subscribe(conversationId, from, (event, data, eventId) =>
          write({ event, data: JSON.stringify(data), ...(eventId === undefined ? {} : { id: eventId }) }),
        ),
      );
      if (extra && !signal?.aborted) cleanups.push(extra(write, end));
      const beat = setInterval(() => {
        if (stream.aborted || stream.closed) return;
        queue = queue.then(() => stream.write(": ping\n\n")).then(
          () => undefined,
          () => undefined,
        );
      }, HEARTBEAT_MS);
      beat.unref?.();
      cleanups.push(() => clearInterval(beat));
      await closed;
    } catch (err) {
      write({ event: "error", data: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) });
    } finally {
      for (const fn of cleanups.reverse()) fn();
      onDone?.();
      if (!signal?.aborted) await queue;
    }
  });
}

export function registerConversationRoutes(hono: Hono, app: App): void {
  hono.post("/api/conversations", async (c) => c.json({ id: await app.agent.createConversation() }));

  hono.get("/api/conversations", async (c) => c.json(await listConversations(app)));

  hono.post("/api/conversations/:id/messages", async (c) => {
    const conversation = await app.agent.conversation(c.req.param("id"));
    requireModel(app);
    const body = await jsonBody(c);
    const { requestId } = body;
    const content = checkContent(body.content);
    if (requestId !== undefined && (typeof requestId !== "string" || requestId === "")) {
      throw new HttpError(400, "requestId must be a non-empty string");
    }
    const wait = c.req.query("wait") === "true";
    const result = await submitInput(conversation, content, { requestId, wait });
    return c.json(result.body, result.status);
  });

  hono.get("/api/conversations/:id/entries", async (c) => {
    const conversation = await app.agent.conversation(c.req.param("id"));
    return c.json(toUiEntries(await allEntries(conversation)));
  });

  hono.get("/api/conversations/:id/events", async (c) => {
    const conversation = await app.agent.conversation(c.req.param("id"));
    return liveStream(c, app, String(conversation.id));
  });
}
