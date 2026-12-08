import { parse } from "yaml";

export class SkillParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillParseError";
  }
}

export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Throws SkillParseError unless `name` is a valid skill name (also guards against path traversal). */
export function assertSkillName(name: unknown): asserts name is string {
  if (typeof name !== "string" || !NAME_RE.test(name)) {
    throw new SkillParseError(`Invalid skill name (must match ${NAME_RE}): ${String(name)}`);
  }
}
const FRONTMATTER_RE = /^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/;

/** Parse an Agent Skills `SKILL.md` (YAML frontmatter with `name`, `description`, then a markdown body). */
export function parseSkillMarkdown(md: string): { name: string; description: string; body: string } {
  const m = FRONTMATTER_RE.exec(md);
  if (!m) throw new SkillParseError("SKILL.md must start with a YAML frontmatter block delimited by ---");
  let fm: unknown;
  try {
    fm = parse(m[1]!);
  } catch (e) {
    throw new SkillParseError(`Invalid YAML frontmatter: ${(e as Error).message}`);
  }
  if (fm === null || typeof fm !== "object" || Array.isArray(fm)) {
    throw new SkillParseError("Frontmatter must be a YAML mapping");
  }
  const { name, description } = fm as Record<string, unknown>;
  if (typeof name !== "string" || !NAME_RE.test(name)) {
    throw new SkillParseError(`Invalid skill name (must match ${NAME_RE}): ${String(name)}`);
  }
  if (typeof description !== "string" || description.trim() === "") {
    throw new SkillParseError("Skill description must not be empty");
  }
  return { name, description: description.trim(), body: m[2]! };
}
