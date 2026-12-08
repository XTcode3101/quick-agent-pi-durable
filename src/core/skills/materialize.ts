import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stringify } from "yaml";
import type { Skill } from "../types.ts";
import { assertSkillName } from "./parse.ts";

export function skillMarkdown(skill: Pick<Skill, "name" | "description" | "body">): string {
  const fm = stringify({ name: skill.name, description: skill.description }).trimEnd();
  return `---\n${fm}\n---\n${skill.body}`;
}

/** Write enabled skills to `<dir>/<name>/SKILL.md`; remove directories of skills that are gone or disabled. */
export async function materializeSkills(skills: Skill[], dir: string): Promise<void> {
  for (const s of skills) assertSkillName(s.name);
  await mkdir(dir, { recursive: true });
  const enabled = skills.filter((s) => s.enabled);
  const keep = new Set(enabled.map((s) => s.name));
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && !keep.has(entry.name)) await rm(join(dir, entry.name), { recursive: true, force: true });
  }
  for (const s of enabled) {
    await mkdir(join(dir, s.name), { recursive: true });
    await writeFile(join(dir, s.name, "SKILL.md"), skillMarkdown(s), "utf8");
  }
}
