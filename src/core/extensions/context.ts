import { join, resolve } from "node:path";
import { defineExtension, type Extension, section } from "@earendil-works/pi-durable";
import type { AgentConfig } from "../types.ts";
import { NAME_RE } from "../skills/parse.ts";

/** Names only: values are secrets and must never reach the prompt. */
const envNames = (env: Record<string, string>) => {
  const keys = Object.keys(env);
  return keys.length === 0 ? "" : `
  env: ${keys.join(", ")}`;
};

/** AGENTS.md and the enabled-skill index as system prompt sections; both re-render per request from the source. */
export function buildContextExtension(source: () => Pick<AgentConfig, "instructions" | "skills">, skillsDir: string): Extension {
  const root = resolve(skillsDir);
  return defineExtension({
    name: "context",
    sections: [
      section("agents-md", () => {
        const md = source().instructions;
        return md.trim() === "" ? undefined : md;
      }),
      section("skills", () => {
        const enabled = source().skills.filter((s) => s.enabled && NAME_RE.test(s.name));
        if (enabled.length === 0) return undefined;
        const lines = enabled.map((s) => `- ${s.name}: ${s.description} (path: ${join(root, s.name, "SKILL.md")})${envNames(s.env)}`);
        return ["Read a skill's SKILL.md with the read tool before using it.", ...lines].join("\n");
      }),
    ],
  });
}
