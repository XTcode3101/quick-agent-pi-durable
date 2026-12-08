import type { Hono } from "hono";
import type { App } from "../app.ts";
import { HttpError, jsonBody } from "./conversations.ts";
import { BAD_SLUG, SLUG_RE } from "./sessions.ts";

const MAX_NAME_CHARS = 60;
const MAX_SESSIONS = 50;
const UNKNOWN = "Không tìm thấy mã chat này.";

/** One registered stream; `onClose` is set once the stream can say goodbye itself. */
export interface OpenStream {
  signal: AbortSignal;
  /** Called by `closeAll(key, true)` instead of aborting `signal`: the stream writes its goodbye and ends. */
  onClose?: () => void;
  done(): void;
}

/**
 * Open event streams per key (a widget in a session, or a session), so taking that access away can end them at once. A stream
 * that is still being opened has no `onClose` yet: it is aborted, and so never writes a snapshot.
 */
export class WidgetStreams {
  private open_ = new Map<string, Set<{ controller: AbortController; stream: OpenStream }>>();

  /** Register a stream; `done()` when it ends. `signal` aborts when the key is closed. */
  open(key: string): OpenStream {
    const controller = new AbortController();
    let set = this.open_.get(key);
    if (set === undefined) this.open_.set(key, (set = new Set()));
    const entry = {
      controller,
      stream: {
        signal: controller.signal,
        done: () => {
          const s = this.open_.get(key);
          s?.delete(entry);
          if (s?.size === 0) this.open_.delete(key);
        },
      } as OpenStream,
    };
    set.add(entry);
    return entry.stream;
  }

  /** End every stream of `key`: with `graceful`, those that can ask to be closed politely do; the rest are aborted. */
  closeAll(key: string, graceful = false): void {
    const entries = [...(this.open_.get(key) ?? [])];
    this.open_.delete(key);
    for (const { controller, stream } of entries) {
      if (graceful && stream.onClose !== undefined) stream.onClose();
      else controller.abort();
    }
  }
}

/** The `WidgetStreams` key of the streams widget `id` has open on session `slug` (neither can contain a slash). */
export const widgetStreamKey = (id: string, slug: string) => `${id}/${slug}`;

function checkName(name: unknown): string {
  const n = typeof name === "string" ? name.trim() : "";
  if (n === "" || n.length > MAX_NAME_CHARS) throw new HttpError(400, `Tên mã chat phải có 1-${MAX_NAME_CHARS} ký tự.`);
  return n;
}

function checkSessions(sessions: unknown): string[] {
  if (!Array.isArray(sessions) || sessions.length === 0) throw new HttpError(400, "Hãy chọn ít nhất một session.");
  const slugs = [...new Set(sessions)];
  if (slugs.length > MAX_SESSIONS) throw new HttpError(400, `Một mã chat có tối đa ${MAX_SESSIONS} session.`);
  for (const s of slugs) {
    if (typeof s !== "string" || !SLUG_RE.test(s)) throw new HttpError(400, BAD_SLUG);
  }
  return slugs as string[];
}

/** A new conversation for each of `slugs` that is not a session, checked again after each wait (one may be deleted meanwhile). */
async function conversationsForMissing(app: App, slugs: string[]): Promise<Map<string, string>> {
  const made = new Map<string, string>();
  for (;;) {
    const slug = slugs.find((s) => !made.has(s) && app.config.getSession(s) === undefined);
    if (slug === undefined) return made;
    made.set(slug, await app.agent.createConversation());
  }
}

/** `/api/widgets`: admin only (the app's default for everything outside `/api/sessions`). */
export function registerWidgetRoutes(hono: Hono, app: App, streams: WidgetStreams): void {
  hono.get("/api/widgets", (c) => c.json(app.config.listWidgets()));

  hono.post("/api/widgets", async (c) => {
    const body = await jsonBody(c);
    const name = checkName(body.name);
    const sessions = checkSessions(body.sessions);
    // Everything is validated: now create conversations for the missing sessions, then session rows and widget at once.
    return c.json(app.config.createWidget(name, sessions, await conversationsForMissing(app, sessions)));
  });

  hono.put("/api/widgets/:id", async (c) => {
    const id = c.req.param("id");
    const sessions = checkSessions((await jsonBody(c)).sessions);
    if (app.config.getWidget(id) === undefined) throw new HttpError(404, UNKNOWN);
    const newSessions = await conversationsForMissing(app, sessions);
    const before = app.config.getWidget(id);
    const widget = app.config.setWidgetSessions(id, sessions, newSessions);
    if (before === undefined || widget === undefined) throw new HttpError(404, UNKNOWN);
    for (const slug of before.sessions) {
      if (!widget.sessions.includes(slug)) streams.closeAll(widgetStreamKey(id, slug));
    }
    return c.json(widget);
  });

  hono.delete("/api/widgets/:id", (c) => {
    const id = c.req.param("id");
    const widget = app.config.getWidget(id);
    if (widget === undefined) throw new HttpError(404, UNKNOWN);
    app.config.deleteWidget(id);
    for (const slug of widget.sessions) streams.closeAll(widgetStreamKey(id, slug));
    return c.json({ ok: true });
  });
}
