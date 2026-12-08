import type { Hono } from "hono";
import type { App } from "../app.ts";
import { CODING_TOOLS, type CodingToolName, type McpServer } from "../../core/types.ts";
import { cancelReminder, listReminders } from "../../core/extensions/remind.ts";
import { HookLoadError } from "../../core/hooks/loader.ts";
import { HOOK_TEMPLATES } from "../../core/hooks/templates.ts";
import { skillMarkdown } from "../../core/skills/materialize.ts";
import { ENV_KEY_RE } from "../../core/skills/env.ts";
import { NAME_RE, parseSkillMarkdown, SkillParseError } from "../../core/skills/parse.ts";
import { HttpError, jsonBody } from "./conversations.ts";

const MCP_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

function checkName(name: string, re: RegExp, what: string): void {
  if (!re.test(name)) throw new HttpError(400, `invalid ${what} name (must match ${re})`);
}

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const isStringRecord = (v: unknown): v is Record<string, string> =>
  v !== null && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((x) => typeof x === "string");

function parseMcp(name: string, body: Record<string, unknown>): McpServer {
  const { transport, command, args, env, url, headers, enabled } = body;
  if (enabled !== undefined && typeof enabled !== "boolean") throw new HttpError(400, "enabled must be a boolean");
  const server: McpServer = { name, transport: "stdio", enabled: enabled ?? true };
  if (transport === "stdio") {
    if (typeof command !== "string" || command.trim() === "") throw new HttpError(400, "stdio transport needs a command");
    server.command = command.trim();
    if (args !== undefined) {
      if (!isStringArray(args)) throw new HttpError(400, "args must be an array of strings");
      server.args = args;
    }
    if (env !== undefined) {
      if (!isStringRecord(env)) throw new HttpError(400, "env must be an object of strings");
      server.env = env;
    }
  } else if (transport === "http") {
    server.transport = "http";
    if (typeof url !== "string" || !URL.canParse(url)) throw new HttpError(400, "http transport needs a valid url");
    server.url = url;
    if (headers !== undefined) {
      if (!isStringRecord(headers)) throw new HttpError(400, "headers must be an object of strings");
      server.headers = headers;
    }
  } else {
    throw new HttpError(400, 'transport must be "stdio" or "http"');
  }
  return server;
}

export function registerConfigRoutes(hono: Hono, app: App): void {
  const { config } = app;

  hono.get("/api/agents-md", (c) => c.json({ body: config.getAgentsMd() }));
  hono.put("/api/agents-md", async (c) => {
    const { body } = await jsonBody(c);
    if (typeof body !== "string") throw new HttpError(400, "body must be a string");
    config.setAgentsMd(body);
    return c.json({ body: config.getAgentsMd() });
  });

  // skills
  const skillJson = (s: ReturnType<typeof config.listSkills>[number]) => ({
    name: s.name,
    description: s.description,
    enabled: s.enabled,
    env: s.env,
    markdown: skillMarkdown(s),
    updatedAt: s.updatedAt,
  });
  hono.get("/api/skills", (c) => c.json(config.listSkills().map(skillJson)));
  hono.put("/api/skills/:name", async (c) => {
    const name = c.req.param("name");
    checkName(name, NAME_RE, "skill");
    const { markdown, enabled, env } = await jsonBody(c);
    if (env !== undefined) {
      if (!isStringRecord(env)) throw new HttpError(400, "env must be an object of strings");
      for (const k of Object.keys(env)) {
        if (!ENV_KEY_RE.test(k)) throw new HttpError(400, `invalid env key (must match ${ENV_KEY_RE}): ${k}`);
      }
    }
    if (typeof markdown !== "string") throw new HttpError(400, "markdown must be a string");
    if (enabled !== undefined && typeof enabled !== "boolean") throw new HttpError(400, "enabled must be a boolean");
    let parsed: ReturnType<typeof parseSkillMarkdown>;
    try {
      parsed = parseSkillMarkdown(markdown);
    } catch (e) {
      if (e instanceof SkillParseError) throw new HttpError(400, e.message);
      throw e;
    }
    if (parsed.name !== name) {
      throw new HttpError(400, `frontmatter name "${parsed.name}" does not match "${name}" in the path`);
    }
    const saved = config.upsertSkill({ ...parsed, enabled: enabled ?? config.getSkill(name)?.enabled ?? true,
      env: env ?? config.getSkill(name)?.env ?? {},
    });
    return c.json(skillJson(saved));
  });
  hono.delete("/api/skills/:name", (c) => {
    const name = c.req.param("name");
    if (config.getSkill(name) === undefined) throw new HttpError(404, `unknown skill: ${name}`);
    config.deleteSkill(name);
    return c.json({ ok: true });
  });

  // MCP
  hono.get("/api/mcp", (c) => {
    const status = new Map(app.agent.mcpStatus().map((s) => [s.name, s]));
    return c.json(
      config.listMcp().map((m) => {
        const s = status.get(m.name);
        return {
          ...m,
          status:
            s === undefined
              ? { state: "connecting", tools: [] }
              : { state: s.state, ...(s.error === undefined ? {} : { error: s.error }), tools: s.tools },
        };
      }),
    );
  });
  hono.put("/api/mcp/:name", async (c) => {
    const name = c.req.param("name");
    checkName(name, MCP_NAME_RE, "MCP server");
    const server = parseMcp(name, await jsonBody(c));
    config.upsertMcp(server);
    return c.json(server);
  });
  hono.delete("/api/mcp/:name", (c) => {
    const name = c.req.param("name");
    if (!config.listMcp().some((m) => m.name === name)) throw new HttpError(404, `unknown MCP server: ${name}`);
    config.deleteMcp(name);
    return c.json({ ok: true });
  });

  // hooks
  hono.get("/api/hooks", (c) =>
    c.json(config.listHooks().map((h) => ({ name: h.name, source: h.source, enabled: h.enabled, updatedAt: h.updatedAt }))),
  );
  hono.get("/api/hooks/templates", (c) => c.json(HOOK_TEMPLATES.map((t) => ({ id: t.id, title: t.title, source: t.source }))));
  hono.put("/api/hooks/:name", async (c) => {
    const name = c.req.param("name");
    checkName(name, NAME_RE, "hook");
    const { source, enabled } = await jsonBody(c);
    if (typeof source !== "string" || source.trim() === "") throw new HttpError(400, "source must be a non-empty string");
    if (enabled !== undefined && typeof enabled !== "boolean") throw new HttpError(400, "enabled must be a boolean");
    try {
      const saved = await app.saveHook(name, source, enabled ?? true);
      return c.json({ name: saved.name, source: saved.source, enabled: saved.enabled, updatedAt: saved.updatedAt });
    } catch (e) {
      if (e instanceof HookLoadError) throw new HttpError(400, e.message);
      throw e;
    }
  });
  hono.delete("/api/hooks/:name", (c) => {
    const name = c.req.param("name");
    if (config.getHook(name) === undefined) throw new HttpError(404, `unknown hook: ${name}`);
    config.deleteHook(name);
    return c.json({ ok: true });
  });

  // coding tools
  hono.get("/api/tools", (c) => c.json({ enabled: config.getCodingTools() }));
  hono.put("/api/tools", async (c) => {
    const { enabled } = await jsonBody(c);
    const known = (v: unknown): v is CodingToolName => CODING_TOOLS.some((n) => n === v);
    if (!Array.isArray(enabled) || !enabled.every(known)) {
      throw new HttpError(400, `enabled must be an array of: ${CODING_TOOLS.join(", ")}`);
    }
    config.setCodingTools(enabled);
    await app.idle(); // the change reloads behind the save: the next model request already sees it
    return c.json({ enabled: config.getCodingTools() });
  });

  // reminders
  hono.get("/api/reminders", async (c) => c.json(await listReminders(app.agent.raw)));
  hono.delete("/api/reminders/:id", async (c) => {
    const id = c.req.param("id");
    if (!(await cancelReminder(app.agent.raw, id))) throw new HttpError(404, `no live reminder ${id}`);
    return c.json({ ok: true });
  });
}
