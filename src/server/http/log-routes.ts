import type { Hono } from "hono";
import type { App } from "../app.ts";
import { toUiEntries } from "../../core/stream/ui-entries.ts";
import { principalOf } from "./auth.ts";
import { allEntries, HttpError } from "./conversations.ts";
import { SLUG_RE } from "./sessions.ts";

const MAX_ITEMS = 500;
const MAX_MESSAGE = 500;

/** One line of a room's log. */
export interface LogItem {
  at: number;
  /** model: the model answered with an error; tool: a tool call failed; system: a pi-durable report. */
  source: "model" | "tool" | "system";
  kind: string;
  message: string;
  entryId?: string;
}

const clip = (v: unknown) => {
  const text = typeof v === "string" ? v : JSON.stringify(v) ?? String(v);
  return text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE)}…` : text;
};

/**
 * Errors per room, for the admin: model and tool errors are read from the transcript (it already keeps them), reports of
 * pi-durable from the store. `GET /api/logs` lists every stored report with its room.
 */
export function registerLogRoutes(hono: Hono, app: App): void {
  hono.get("/api/sessions/:slug/logs", async (c) => {
    // Under /api/sessions, which users may call: the role is checked here, before any lookup.
    if (principalOf(c).role !== "admin") throw new HttpError(403, "forbidden");
    const slug = c.req.param("slug");
    const session = SLUG_RE.test(slug) ? app.config.getSession(slug) : undefined;
    if (session === undefined) throw new HttpError(404, `unknown session: ${slug}`);
    const conversation = await app.agent.conversation(session.conversationId);
    const items: LogItem[] = [];
    for (const e of toUiEntries(await allEntries(conversation))) {
      if (e.kind === "system" && e.role === "assistant" && e.text.startsWith("Error: ")) {
        items.push({ at: e.createdAt, source: "model", kind: "model_error", message: clip(e.text.slice(7)), entryId: e.id });
      } else if (e.kind === "tool" && e.tool?.isError) {
        items.push({ at: e.createdAt, source: "tool", kind: e.tool.name, message: clip(e.tool.result), entryId: e.id });
      }
    }
    for (const r of app.config.listErrorLogs({ conversationId: session.conversationId, limit: MAX_ITEMS })) {
      items.push({ at: r.at, source: "system", kind: r.kind, message: clip(r.message) });
    }
    items.sort((a, b) => b.at - a.at);
    return c.json({ items: items.slice(0, MAX_ITEMS) });
  });

  hono.get("/api/logs", (c) => {
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 200) || 200, 1), 1000);
    const rooms = new Map(app.config.listSessions().map((s) => [s.conversationId, s]));
    const items = app.config.listErrorLogs({ limit }).map((r) => {
      const room = r.conversationId === null ? undefined : rooms.get(r.conversationId);
      return { ...r, slug: room?.slug ?? null, title: room?.title ?? null };
    });
    return c.json({ items });
  });
}
