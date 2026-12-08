import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { NAME_RE, parseSkillMarkdown } from "./skills/parse.ts";
import type { AgentConfig, HookModule, McpServer, Skill } from "./types.ts";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const isStringRecord = (v: unknown): v is Record<string, string> =>
  isRecord(v) && Object.values(v).every((x) => typeof x === "string");

const readText = (file: string) => readFileSync(file, "utf8").replace(/^\uFEFF/, "");
const mtime = (file: string) => Math.round(statSync(file).mtimeMs);

/**
 * Read `AGENTS.md`, `skills/<dir>/SKILL.md`, `hooks/<name>.ts` and `mcp.json` from `dir`. What the directory does not
 * have is absent from the result. A file that cannot be used goes to `onError` and is skipped; the others still load.
 */
export function readConfigDir(dir: string, onError: (err: Error) => void): Partial<AgentConfig> {
  const out: Partial<AgentConfig> = {};
  /** Run `read` for `path`; an error is reported with the path in front. */
  const guard = (path: string, read: () => void) => {
    try {
      read();
    } catch (e) {
      onError(new Error(`${path}: ${e instanceof Error ? e.message : String(e)}`, { cause: e }));
    }
  };
  if (!existsSync(dir)) {
    onError(new Error(`${dir}: config directory does not exist`));
    return out;
  }

  const agentsMd = join(dir, "AGENTS.md");
  if (existsSync(agentsMd)) {
    guard(agentsMd, () => {
      out.instructions = readText(agentsMd);
    });
  }

  const skillsDir = join(dir, "skills");
  if (existsSync(skillsDir)) {
    guard(skillsDir, () => {
      const skills: Skill[] = [];
      for (const name of readdirSync(skillsDir).sort()) {
        const file = join(skillsDir, name, "SKILL.md");
        if (!existsSync(file)) continue;
        guard(file, () => {
          const parsed = parseSkillMarkdown(readText(file));
          if (skills.some((s) => s.name === parsed.name)) throw new Error(`duplicate skill name "${parsed.name}"`);
          skills.push({ ...parsed, enabled: true, env: {}, updatedAt: mtime(file) });
        });
      }
      out.skills = skills;
    });
  }

  const hooksDir = join(dir, "hooks");
  if (existsSync(hooksDir)) {
    guard(hooksDir, () => {
      const hooks: HookModule[] = [];
      for (const entry of readdirSync(hooksDir).sort()) {
        if (!entry.endsWith(".ts") || entry.endsWith(".d.ts")) continue;
        const file = join(hooksDir, entry);
        guard(file, () => {
          const name = basename(entry, ".ts");
          if (!NAME_RE.test(name)) throw new Error(`invalid hook name (must match ${NAME_RE})`);
          hooks.push({ name, source: readText(file), enabled: true, updatedAt: mtime(file) });
        });
      }
      out.hooks = hooks;
    });
  }

  const mcpFile = join(dir, "mcp.json");
  if (existsSync(mcpFile)) {
    guard(mcpFile, () => {
      const servers = parseMcpFile(readText(mcpFile));
      const list: McpServer[] = [];
      for (const [name, entry] of Object.entries(servers)) {
        guard(`${mcpFile}: server "${name}"`, () => list.push(toMcpServer(name, entry)));
      }
      out.mcpServers = list;
    });
  }
  return out;
}

function parseMcpFile(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // JSON.parse messages quote file content, which may hold keys.
    throw new Error("invalid JSON");
  }
  if (!isRecord(parsed) || !isRecord(parsed.mcpServers)) throw new Error('expected an object with an "mcpServers" map');
  return parsed.mcpServers;
}

function toMcpServer(name: string, entry: unknown): McpServer {
  if (!isRecord(entry)) throw new Error("must be an object");
  const { command, args, env, url, headers } = entry;
  if (typeof command === "string" && command !== "") {
    if (args !== undefined && !isStringArray(args)) throw new Error("args must be an array of strings");
    if (env !== undefined && !isStringRecord(env)) throw new Error("env must be an object of strings");
    return { name, transport: "stdio", command, ...(args && { args }), ...(env && { env }), enabled: true };
  }
  if (typeof url === "string" && URL.canParse(url)) {
    if (headers !== undefined && !isStringRecord(headers)) throw new Error("headers must be an object of strings");
    return { name, transport: "http", url, ...(headers && { headers }), enabled: true };
  }
  throw new Error("needs a command or a valid url");
}
