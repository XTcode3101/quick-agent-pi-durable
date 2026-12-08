import type { Skill } from "../types.ts";

export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Env of the enabled skills, by name ascending; a later skill overrides an earlier one and its key is a conflict. */
export function mergeSkillEnv(skills: Skill[]): { env: Record<string, string>; conflicts: string[] } {
  const env: Record<string, string> = {};
  const conflicts: string[] = [];
  const enabled = skills.filter((s) => s.enabled).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const s of enabled) {
    for (const [k, v] of Object.entries(s.env)) {
      if (Object.hasOwn(env, k) && !conflicts.includes(k)) conflicts.push(k);
      env[k] = v;
    }
  }
  return { env, conflicts };
}
