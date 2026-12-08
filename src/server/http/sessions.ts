import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { SubmissionId } from "@earendil-works/pi-durable";
import type { Hono } from "hono";
import type { App } from "../app.ts";
import type { Session } from "../../data/types.ts";
import { canAccessSession, principalOf, type Principal } from "./auth.ts";
import { checkContent, HttpError, jsonBody, liveStream, requireModel, submitInput } from "./conversations.ts";
import type { Presence } from "./presence.ts";
import { widgetStreamKey, type WidgetStreams } from "./widget-routes.ts";

export const SLUG_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export const BAD_SLUG = "Tên session chỉ gồm chữ không dấu, số, - và _, tối đa 64 ký tự.";
/** Shown as `[<name>]: `, so no brackets or line breaks. */
const NAME_RE = /^[^\[\]\r\n]{1,40}$/;

function checkSlug(slug: unknown): string {
  if (typeof slug !== "string" || !SLUG_RE.test(slug)) throw new HttpError(400, BAD_SLUG);
  return slug;
}

/** `/api/sessions` is open to every principal, so its admin-only routes check the role here, before any lookup. */
function checkAdmin(principal: Principal): void {
  if (principal.role !== "admin") throw new HttpError(403, "forbidden");
}

function checkName(name: unknown): string {
  const n = typeof name === "string" ? name.trim() : "";
  if (!NAME_RE.test(n)) throw new HttpError(400, "name must be 1-40 characters, without [ ] or line breaks");
  return n;
}

function existing(app: App, slug: string, principal: Principal): Session {
  checkSlug(slug);
  if (!canAccessSession(principal, slug)) throw new HttpError(403, "forbidden");
  const session = app.config.getSession(slug);
  if (session === undefined) throw new HttpError(404, `unknown session: ${slug}`);
  return session;
}

/** The session is still the one `session` describes: not deleted, and not deleted and created again. */
function stillThere(app: App, session: Session): boolean {
  return app.config.getSession(session.slug)?.conversationId === session.conversationId;
}

/** One create or delete per app and slug at a time, so two creations do not make two conversations. */
const locks = new WeakMap<App, Map<string, Promise<unknown>>>();

async function withSessionLock<T>(app: App, slug: string, run: () => Promise<T> | T): Promise<T> {
  let running = locks.get(app);
  if (running === undefined) locks.set(app, (running = new Map()));
  const prev = running.get(slug) ?? Promise.resolve();
  const next = prev.then(run, run);
  running.set(slug, next);
  try {
    return await next;
  } finally {
    if (running.get(slug) === next) running.delete(slug);
  }
}

/** The session for `slug`, created (with a new conversation) if missing. */
async function ensureSession(app: App, slug: string): Promise<{ slug: string; conversationId: string; created: boolean }> {
  return withSessionLock(app, slug, async () => {
    const found = app.config.getSession(slug);
    if (found !== undefined) return { slug, conversationId: found.conversationId, created: false };
    const conversationId = await app.agent.createConversation();
    // A widget may have created the session while the conversation was being made.
    const raced = app.config.getSession(slug);
    if (raced !== undefined) return { slug, conversationId: raced.conversationId, created: false };
    app.config.createSession(slug, conversationId);
    return { slug, conversationId, created: true };
  });
}

/** `streams` ends a widget's streams when it is deleted or loses the session; `sessionStreams` those of a session when it is deleted. */
export function registerSessionRoutes(
  hono: Hono,
  app: App,
  presence: Presence,
  streams: WidgetStreams,
  sessionStreams: WidgetStreams,
): void {
  hono.post("/api/sessions", async (c) => {
    checkAdmin(principalOf(c));
    return c.json(await ensureSession(app, checkSlug((await jsonBody(c)).slug)));
  });

  /** Checks that the session is there for this caller; it never creates one. */
  hono.post("/api/sessions/:slug/join", (c) => {
    const { slug, conversationId } = existing(app, c.req.param("slug"), principalOf(c));
    return c.json({ slug, conversationId });
  });

  hono.delete("/api/sessions/:slug", async (c) => {
    checkAdmin(principalOf(c));
    const slug = checkSlug(c.req.param("slug"));
    // From the removal on nobody can join, send or open a stream. It waits for a creation in flight for this slug.
    const removed = await withSessionLock(app, slug, () => app.config.removeSession(slug));
    if (removed === undefined) throw new HttpError(404, `Không tìm thấy session: ${slug}`);
    sessionStreams.closeAll(slug, true);
    // Everything the conversation does, background work (reminders, `waiting`) included.
    await app.agent.abort({ conversationId: removed.conversationId, background: true });
    return c.json({ ok: true });
  });

  hono.get("/api/sessions", (c) => {
    const principal = principalOf(c);
    return c.json(
      app.config
        .listSessions()
        .filter((s) => canAccessSession(principal, s.slug))
        .map((s) => ({ slug: s.slug, conversationId: s.conversationId, createdAt: s.createdAt })),
    );
  });

  hono.post("/api/sessions/:slug/messages", async (c) => {
    const session = existing(app, c.req.param("slug"), principalOf(c));
    requireModel(app);
    const body = await jsonBody(c);
    const name = checkName(body.name);
    const content = checkContent(body.content);
    const conversation = await app.agent.conversation(session.conversationId);
    const result = await submitInput(conversation, `[${name}]: ${content}`);
    if (!stillThere(app, session)) {
      // The session was deleted while this was being submitted, possibly after the delete's own abort: stop the run here.
      await app.agent.abort({ conversationId: session.conversationId, background: true });
      throw new HttpError(404, `unknown session: ${session.slug}`);
    }
    return c.json(result.body, 202);
  });

  hono.get("/api/sessions/:slug/messages/:submissionId", async (c) => {
    const session = existing(app, c.req.param("slug"), principalOf(c));
    const raw = c.req.param("submissionId");
    if (!/^\d{1,15}$/.test(raw)) throw new HttpError(404, "unknown message");
    const submission = await app.agent.raw.submission(Number(raw) as SubmissionId, BACKGROUND_CONTEXT);
    const record = await submission?.status(BACKGROUND_CONTEXT);
    if (record === undefined || String(record.conversationId) !== session.conversationId) {
      throw new HttpError(404, "unknown message");
    }
    return c.json({
      status: record.status,
      ...(record.status === "unanswered" ? { reason: record.reason } : {}),
      placed: record.entry !== undefined,
    });
  });

  hono.post("/api/sessions/:slug/abort", async (c) => {
    const session = existing(app, c.req.param("slug"), principalOf(c));
    await app.agent.abort({ conversationId: session.conversationId });
    return c.json({ ok: true });
  });

  hono.get("/api/sessions/:slug/events", async (c) => {
    const principal = principalOf(c);
    const session = existing(app, c.req.param("slug"), principal);
    const rawName = c.req.query("name");
    const name = rawName === undefined || rawName.trim() === "" ? undefined : checkName(rawName);
    const conversation = await app.agent.conversation(session.conversationId);
    // Register first, then check that the widget and the session are still there: a change in between has either closed
    // this stream or is seen here.
    const widgetStream = principal.role === "widget" ? streams.open(widgetStreamKey(principal.widgetId, session.slug)) : undefined;
    const sessionStream = sessionStreams.open(session.slug);
    const done = () => {
      widgetStream?.done();
      sessionStream.done();
    };
    const refuse = (status: 401 | 403 | 404, message: string): never => {
      done();
      throw new HttpError(status, message);
    };
    if (!stillThere(app, session)) refuse(404, `unknown session: ${session.slug}`);
    if (principal.role === "widget") {
      const widget = app.config.getWidget(principal.widgetId);
      if (widget === undefined) refuse(401, "unauthorized");
      else if (!widget.sessions.includes(session.slug)) refuse(403, "forbidden");
    }
    const signal = widgetStream === undefined ? sessionStream.signal : AbortSignal.any([widgetStream.signal, sessionStream.signal]);
    return liveStream(c, app, String(conversation.id), (write, end) => {
      sessionStream.onClose = () => {
        write({ event: "deleted", data: "{}" });
        end();
      };
      const sendPresence = (online: string[]) => write({ event: "presence", data: JSON.stringify({ online }) });
      // Join first (others hear about it), then give this connection the current list and later changes.
      const leave = name === undefined ? undefined : presence.join(session.slug, name);
      sendPresence(presence.online(session.slug));
      const unsubscribe = presence.subscribe(session.slug, sendPresence);
      return () => {
        unsubscribe();
        leave?.();
      };
    }, signal, done);
  });
}
