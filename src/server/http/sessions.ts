import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { SubmissionId } from "@earendil-works/pi-durable";
import type { Hono } from "hono";
import type { App } from "../app.ts";
import type { Session } from "../../data/types.ts";
import { newSessionSlug } from "../../data/ids.ts";
import { presentedTokens, principalOf, type Principal } from "./auth.ts";
import { checkContent, HttpError, jsonBody, liveStream, requireModel, submitInput } from "./conversations.ts";
import type { Presence } from "./presence.ts";
import { memberStreamKey, type StreamRegistry } from "./streams.ts";

export const SLUG_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export const BAD_SLUG = "Tên session chỉ gồm chữ không dấu, số, - và _, tối đa 64 ký tự.";
/** Shown as `[<name>]: `, so no brackets or line breaks. */
export const NAME_RE = /^[^\[\]\r\n]{1,40}$/;
/** Invisible, control and format characters, and spaces other than the plain one: they would let two names look alike. */
const HIDDEN_RE = /[\p{C}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u;
const TITLE_RE = /^[^\r\n]{1,80}$/;
export const DEFAULT_TITLE = "Cuộc chat mới";
const NOT_FOUND = (slug: string) => `unknown session: ${slug}`;

function checkSlug(slug: unknown): string {
  if (typeof slug !== "string" || !SLUG_RE.test(slug)) throw new HttpError(400, BAD_SLUG);
  return slug;
}

export function checkName(name: unknown): string {
  const n = typeof name === "string" ? name.trim() : "";
  if (!NAME_RE.test(n) || HIDDEN_RE.test(n)) throw new HttpError(400, "Tên dài 1-40 ký tự, không chứa [ ], xuống dòng hay ký tự ẩn.");
  return n;
}

function checkTitle(title: unknown): string {
  const t = typeof title === "string" ? title.trim() : "";
  if (!TITLE_RE.test(t)) throw new HttpError(400, "Tiêu đề dài 1-80 ký tự, không xuống dòng.");
  return t;
}

/** Whether `principal` sees room `session`: the admin every room, a user the rooms it is a member of. */
function canSee(app: App, principal: Principal, session: Session): boolean {
  if (principal.role === "admin") return true;
  return app.config.isMember(session.slug, principal.userId);
}

/** The room, if this caller sees it; 404 otherwise (a room one may not enter looks like one that does not exist). */
function existing(app: App, slug: string, principal: Principal): Session {
  checkSlug(slug);
  const session = app.config.getSession(slug);
  if (session === undefined || !canSee(app, principal, session)) throw new HttpError(404, NOT_FOUND(slug));
  return session;
}

/** 403 unless the caller is a user who owns `session`. */
function checkOwner(principal: Principal, session: Session): string {
  if (principal.role !== "user" || session.ownerId !== principal.userId) throw new HttpError(403, "forbidden");
  return principal.userId;
}

/** The session is still the one `session` describes: not deleted, and not deleted and created again. */
function stillThere(app: App, session: Session): boolean {
  return app.config.getSession(session.slug)?.conversationId === session.conversationId;
}

/** The name a message is sent under: a user's own (required), or the admin's choice, "admin" by default. */
function senderName(principal: Principal, given: unknown): string {
  if (principal.role === "user") {
    if (principal.name === null) throw new HttpError(400, "Hãy đặt tên trước khi chat");
    return principal.name;
  }
  return given === undefined ? "admin" : checkName(given);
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
    // Another request may have created the session while the conversation was being made.
    const raced = app.config.getSession(slug);
    if (raced !== undefined) return { slug, conversationId: raced.conversationId, created: false };
    app.config.createSession(slug, conversationId);
    return { slug, conversationId, created: true };
  });
}

/** Delete room `slug`: from then on nobody can join, send or open a stream; its streams end and its work is stopped. */
export async function deleteSession(app: App, sessionStreams: StreamRegistry, slug: string): Promise<boolean> {
  const removed = await withSessionLock(app, slug, () => app.config.removeSession(slug));
  if (removed === undefined) return false;
  sessionStreams.closeAll(slug, true);
  // Everything the conversation does, background work (reminders, `waiting`) included.
  await app.agent.abort({ conversationId: removed.conversationId, background: true });
  return true;
}

/** `memberStreams` ends a user's streams on a room it leaves; `sessionStreams` those of a room when it is deleted. */
export function registerSessionRoutes(
  hono: Hono,
  app: App,
  presence: Presence,
  memberStreams: StreamRegistry,
  sessionStreams: StreamRegistry,
): void {
  hono.post("/api/sessions", async (c) => {
    const principal = principalOf(c);
    const body = await jsonBody(c);
    if (principal.role === "admin") return c.json(await ensureSession(app, checkSlug(body.slug)));
    if (body.slug !== undefined) throw new HttpError(403, "forbidden");
    const title = body.title === undefined ? DEFAULT_TITLE : checkTitle(body.title);
    const conversationId = await app.agent.createConversation();
    const slug = newSessionSlug();
    app.config.createOwnedSession(slug, conversationId, principal.userId, title);
    return c.json(app.config.listSessionsFor(principal.userId).find((v) => v.slug === slug));
  });

  hono.get("/api/sessions", (c) => {
    const principal = principalOf(c);
    if (principal.role === "admin") {
      const byslug = new Map(app.config.listSessions().map((s) => [s.slug, s.conversationId]));
      return c.json(app.config.listSessionViews().map((v) => ({ ...v, conversationId: byslug.get(v.slug) })));
    }
    return c.json(app.config.listSessionsFor(principal.userId));
  });

  /** Checks that the session is there for this caller; it never creates one. */
  hono.post("/api/sessions/:slug/join", (c) => {
    const { slug, conversationId } = existing(app, c.req.param("slug"), principalOf(c));
    return c.json({ slug, conversationId });
  });

  hono.patch("/api/sessions/:slug", async (c) => {
    const principal = principalOf(c);
    const session = existing(app, c.req.param("slug"), principal);
    checkOwner(principal, session);
    const title = checkTitle((await jsonBody(c)).title);
    app.config.setSessionTitle(session.slug, title);
    return c.json({ slug: session.slug, title });
  });

  hono.delete("/api/sessions/:slug", async (c) => {
    const principal = principalOf(c);
    const slug = checkSlug(c.req.param("slug"));
    if (principal.role !== "admin") checkOwner(principal, existing(app, slug, principal));
    if (!(await deleteSession(app, sessionStreams, slug))) throw new HttpError(404, `Không tìm thấy session: ${slug}`);
    return c.json({ ok: true });
  });

  hono.get("/api/sessions/:slug/members", (c) => {
    const session = existing(app, c.req.param("slug"), principalOf(c));
    return c.json(app.config.listMembers(session.slug));
  });

  hono.post("/api/sessions/:slug/members", async (c) => {
    const principal = principalOf(c);
    const session = existing(app, c.req.param("slug"), principal);
    checkOwner(principal, session);
    const userId = (await jsonBody(c)).userId;
    if (typeof userId !== "string" || app.config.getUser(userId.trim()) === undefined) throw new HttpError(404, "Không có user này");
    app.config.addMember(session.slug, userId.trim());
    return c.json(app.config.listMembers(session.slug));
  });

  hono.delete("/api/sessions/:slug/members/:userId", (c) => {
    const principal = principalOf(c);
    const session = existing(app, c.req.param("slug"), principal);
    const userId = c.req.param("userId");
    const self = principal.role === "user" && principal.userId === userId;
    if (self && session.ownerId === userId) throw new HttpError(400, "Chủ phòng không rời được phòng, hãy xóa phòng");
    if (!self) checkOwner(principal, session);
    if (!app.config.removeMember(session.slug, userId)) throw new HttpError(404, "Không có user này trong phòng");
    memberStreams.closeAll(memberStreamKey(userId, session.slug), true);
    return c.json({ ok: true });
  });

  hono.post("/api/sessions/:slug/messages", async (c) => {
    const principal = principalOf(c);
    const session = existing(app, c.req.param("slug"), principal);
    requireModel(app);
    const body = await jsonBody(c);
    const name = senderName(principal, body.name);
    const content = checkContent(body.content);
    const conversation = await app.agent.conversation(session.conversationId);
    const result = await submitInput(conversation, `[${name}]: ${content}`);
    if (!stillThere(app, session)) {
      // The session was deleted while this was being submitted, possibly after the delete's own abort: stop the run here.
      await app.agent.abort({ conversationId: session.conversationId, background: true });
      throw new HttpError(404, NOT_FOUND(session.slug));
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
    // A user is online under its own name; the admin only under one it gives.
    const name = principal.role === "user" ? (principal.name ?? undefined) : rawName === undefined || rawName.trim() === "" ? undefined : checkName(rawName);
    const conversation = await app.agent.conversation(session.conversationId);
    // Register first, then check that the member and the session are still there: a change in between has either closed
    // this stream or is seen here.
    const memberStream = principal.role === "user" ? memberStreams.open(memberStreamKey(principal.userId, session.slug)) : undefined;
    const sessionStream = sessionStreams.open(session.slug);
    const done = () => {
      memberStream?.done();
      sessionStream.done();
    };
    const refuse = (status: 401 | 404, message: string): never => {
      done();
      throw new HttpError(status, message);
    };
    if (!stillThere(app, session)) refuse(404, NOT_FOUND(session.slug));
    if (principal.role === "user") {
      // The token may have been rotated (or the user deleted) since the request was authenticated.
      const current = presentedTokens(c).some((t) => app.config.findUserByToken(t)?.id === principal.userId);
      if (!current) refuse(401, "unauthorized");
      else if (!app.config.isMember(session.slug, principal.userId)) refuse(404, NOT_FOUND(session.slug));
    }
    const signal = memberStream === undefined ? sessionStream.signal : AbortSignal.any([memberStream.signal, sessionStream.signal]);
    return liveStream(c, app, String(conversation.id), (write, end) => {
      const goodbye = () => {
        write({ event: "deleted", data: "{}" });
        end();
      };
      sessionStream.onClose = goodbye;
      if (memberStream !== undefined) memberStream.onClose = goodbye;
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
