import type { Hono } from "hono";
import type { App } from "../app.ts";
import { nameKey } from "../../data/ids.ts";
import { principalOf } from "./auth.ts";
import { HttpError, jsonBody } from "./conversations.ts";
import { checkName, deleteSession } from "./sessions.ts";
import { ofUser, type StreamRegistry } from "./streams.ts";

const MAX_NOTE_CHARS = 200;
const UNKNOWN = "Không có user này";
const TAKEN = "Tên này đã có người dùng";

function checkNote(note: unknown): string {
  const n = note === undefined ? "" : typeof note === "string" ? note.trim() : null;
  if (n === null || n.length > MAX_NOTE_CHARS) throw new HttpError(400, `Ghi chú tối đa ${MAX_NOTE_CHARS} ký tự.`);
  return n;
}

/**
 * `/api/users` (admin only, the app's default outside `/api/sessions` and `/api/me`) and `/api/me` (anyone signed in).
 * Taking a user's access away ends its open streams: `memberStreams` holds them by user and room.
 */
export function registerUserRoutes(hono: Hono, app: App, memberStreams: StreamRegistry, sessionStreams: StreamRegistry): void {
  hono.get("/api/users", (c) => c.json(app.config.listUsers()));

  hono.post("/api/users", async (c) => {
    const { user, token } = app.config.createUser(checkNote((await jsonBody(c)).note));
    return c.json({ id: user.id, note: user.note, token });
  });

  hono.put("/api/users/:id", async (c) => {
    const user = app.config.setUserNote(c.req.param("id"), checkNote((await jsonBody(c)).note));
    if (user === undefined) throw new HttpError(404, UNKNOWN);
    return c.json(user);
  });

  hono.post("/api/users/:id/token", (c) => {
    const id = c.req.param("id");
    const token = app.config.rotateUserToken(id);
    if (token === undefined) throw new HttpError(404, UNKNOWN);
    memberStreams.closeMatching(ofUser(id));
    return c.json({ token });
  });

  hono.delete("/api/users/:id", async (c) => {
    const id = c.req.param("id");
    const removed = app.config.deleteUser(id);
    if (removed === undefined) throw new HttpError(404, UNKNOWN);
    memberStreams.closeMatching(ofUser(id));
    for (const session of removed) {
      sessionStreams.closeAll(session.slug, true);
      await app.agent.abort({ conversationId: session.conversationId, background: true });
    }
    return c.json({ ok: true, deletedSessions: removed.map((s) => s.slug) });
  });

  hono.get("/api/me", (c) => {
    const p = principalOf(c);
    return c.json(p.role === "user" ? { id: p.userId, name: p.name } : { id: null, name: "admin" });
  });

  hono.put("/api/me", async (c) => {
    const p = principalOf(c);
    if (p.role !== "user") throw new HttpError(403, "forbidden");
    const name = checkName((await jsonBody(c)).name);
    if (nameKey(name) === "admin") throw new HttpError(409, TAKEN);
    const result = app.config.setUserName(p.userId, name);
    if (result === "missing") throw new HttpError(401, "unauthorized");
    if (result === "taken") throw new HttpError(409, TAKEN);
    return c.json({ id: p.userId, name });
  });
}
