import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";

const digest = (s: string) => createHash("sha256").update(s).digest();

/** Constant-time comparison (hashing first makes the lengths equal). */
export function tokenMatches(given: string | undefined, expected: string): boolean {
  if (given === undefined) return false;
  return timingSafeEqual(digest(given), digest(expected));
}

/** Who is calling, resolved from the presented token. */
export type Principal = { role: "admin" } | { role: "widget"; widgetId: string; sessions: string[] };

export interface AuthOptions {
  /** Full access: dashboard, config APIs and every session. */
  dashboardToken: string;
  /** A chat id (`w_...`, a widget in the code) is the other credential: it opens the sessions assigned to it, and nothing else. */
  findWidget?: (id: string) => { id: string; sessions: string[] } | undefined;
}

type PrincipalEnv = { Variables: { principal: Principal } };

/** The principal `authenticate()` stored for this request. */
export function principalOf(c: Context): Principal {
  const p = (c as Context<PrincipalEnv>).get("principal");
  if (p === undefined) throw new Error("principalOf() called before authenticate()");
  return p;
}

function resolvePrincipal(token: string, opts: AuthOptions): Principal | undefined {
  if (tokenMatches(token, opts.dashboardToken)) return { role: "admin" };
  const widget = token === "" ? undefined : opts.findWidget?.(token);
  if (widget !== undefined) return { role: "widget", widgetId: widget.id, sessions: [...widget.sessions] };
  return undefined;
}

/**
 * Requires `Authorization: Bearer <token>` or `?token=<token>` (EventSource cannot send headers) and stores the
 * resulting Principal; 401 otherwise.
 */
export function authenticate(opts: AuthOptions): MiddlewareHandler {
  return async (c, next) => {
    const header = c.req.header("authorization");
    const bearer = header !== undefined && /^Bearer /i.test(header) ? header.slice(7).trim() : undefined;
    const candidates = [bearer, c.req.query("token")].filter((t): t is string => t !== undefined);
    for (const token of candidates) {
      const principal = resolvePrincipal(token, opts);
      if (principal !== undefined) {
        (c as Context<PrincipalEnv>).set("principal", principal);
        return next();
      }
    }
    return c.json({ error: "unauthorized" }, 401);
  };
}

/** 403 unless the principal is the dashboard admin. Runs after `authenticate()`. */
export function requireAdmin(): MiddlewareHandler {
  return async (c, next) => {
    if (principalOf(c).role !== "admin") return c.json({ error: "forbidden" }, 403);
    return next();
  };
}

export function canAccessSession(p: Principal, slug: string): boolean {
  return p.role === "widget" ? p.sessions.includes(slug) : true;
}

/** Tokens of earlier versions: no longer accepted, but still kept away from the agent's tools. */
const RETIRED = ["AUTH_TOKEN", "CHAT_TOKEN"];

/**
 * Read DASHBOARD_TOKEN (generated when missing or blank) and remove it from `env`, with the retired tokens, so the
 * agent's tools never see them. `retired` names the retired ones that were set.
 */
export function resolveTokens(env: NodeJS.ProcessEnv): { dashboardToken: string; generated: boolean; retired: string[] } {
  const given = env.DASHBOARD_TOKEN?.trim();
  const retired = RETIRED.filter((name) => env[name]?.trim());
  for (const name of ["DASHBOARD_TOKEN", ...RETIRED]) delete env[name];
  return { dashboardToken: given || randomBytes(24).toString("base64url"), generated: !given, retired };
}
