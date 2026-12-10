import { readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import type { App } from "../app.ts";
import { authenticate, requireAdmin } from "./auth.ts";
import { registerConfigRoutes } from "./config-routes.ts";
import { HttpError, registerConversationRoutes } from "./conversations.ts";
import { UnknownConversationError } from "../../core/stream/live-hub.ts";
import { registerModelRoutes } from "./model-routes.ts";
import { Presence } from "./presence.ts";
import { registerSessionRoutes } from "./sessions.ts";
import { registerWidgetRoutes, WidgetStreams } from "./widget-routes.ts";

export interface HttpAppOptions {
  /** ADMIN_TOKEN: opens everything. Every `/api/*` route needs it or a user token, as `Authorization: Bearer <token>` or `?token=<token>`. */
  dashboardToken: string;
  /** Static UI root; defaults to `<project>/public`. */
  publicDir?: string;
  presence?: Presence;
}

/** Largest request body `/api/*` reads. */
export const MAX_BODY_BYTES = 256 * 1024;

const DEFAULT_PUBLIC = resolve(import.meta.dirname, "../../../public");

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

/** CORS for what other origins embed: the session API, the widget and the chat core it imports. */
const PUBLIC_CORS = cors({
  origin: "*",
  allowMethods: ["GET", "POST", "OPTIONS"],
  allowHeaders: ["Authorization", "Content-Type", "Last-Event-ID"],
  maxAge: 600,
});

export function createHttpApp(app: App, opts: HttpAppOptions): Hono {
  const hono = new Hono();
  const presence = opts.presence ?? new Presence();
  const publicDir = resolve(opts.publicDir ?? DEFAULT_PUBLIC);
  const widgetStreams = new WidgetStreams();
  const sessionStreams = new WidgetStreams();

  hono.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
    if (err instanceof UnknownConversationError) return c.json({ error: err.message }, 404);
    console.error("[http] unhandled error:", err);
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
  });

  // CORS before auth, so a preflight (which never carries the token) is answered.
  hono.use("/api/sessions", PUBLIC_CORS);
  hono.use("/api/sessions/*", PUBLIC_CORS);
  hono.use("/widget.js", PUBLIC_CORS);
  hono.use("/assets/chat-core.js", PUBLIC_CORS);
  hono.use("/api/*", authenticate({ dashboardToken: opts.dashboardToken, findWidget: (id) => app.config.getWidget(id), findUser: (t) => app.config.findUserByToken(t) }));
  // Admin-only by default: only the session routes are open to chat ids (and check the role themselves where needed).
  const admin = requireAdmin();
  const open = (path: string) => path === "/api/sessions" || path.startsWith("/api/sessions/") || path === "/api/me";
  hono.use("/api/*", (c, next) => (open(c.req.path) ? next() : admin(c, next)));
  hono.use(
    "/api/*",
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) => c.json({ error: `request body is larger than ${MAX_BODY_BYTES} bytes` }, 413),
    }),
  );

  registerConversationRoutes(hono, app);
  registerSessionRoutes(hono, app, presence, widgetStreams, sessionStreams);
  registerWidgetRoutes(hono, app, widgetStreams);
  registerConfigRoutes(hono, app);
  registerModelRoutes(hono, app);
  hono.all("/api/*", (c) => c.json({ error: "not found" }, 404));

  /** Serve `rel` under `publicDir`; 404 for anything missing or outside it. */
  const serve = async (c: Context, rel: string) => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(rel);
    } catch {
      return c.json({ error: "not found" }, 404);
    }
    const file = resolve(publicDir, `.${sep}${decoded}`);
    if (decoded.includes("\0") || !file.startsWith(publicDir + sep)) return c.json({ error: "not found" }, 404);
    try {
      if (!(await stat(file)).isFile()) return c.json({ error: "not found" }, 404);
      const body = await readFile(file);
      c.header("Content-Type", TYPES[extname(file).toLowerCase()] ?? "application/octet-stream");
      c.header("Cache-Control", "no-cache");
      return c.body(body);
    } catch {
      return c.json({ error: "not found" }, 404);
    }
  };
  /** The part of the path after `prefix`. */
  const rest = (c: Context, prefix: string) => c.req.path.slice(prefix.length);

  hono.get("/", (c) => serve(c, "dashboard/index.html"));
  hono.get("/dashboard", (c) => serve(c, "dashboard/index.html"));
  hono.get("/dashboard/", (c) => serve(c, "dashboard/index.html"));
  hono.get("/dashboard/*", (c) => serve(c, `dashboard/${rest(c, "/dashboard/")}`));
  hono.get("/chat", (c) => serve(c, "chat/index.html"));
  hono.get("/chat/", (c) => serve(c, "chat/index.html"));
  hono.get("/chat/*", (c) => serve(c, `chat/${rest(c, "/chat/")}`));
  hono.get("/widget.js", (c) => serve(c, "widget/widget.js"));
  hono.get("/widget-demo", (c) => serve(c, "widget/demo.html"));
  hono.get("/assets/*", (c) => serve(c, `assets/${rest(c, "/assets/")}`));

  return hono;
}
