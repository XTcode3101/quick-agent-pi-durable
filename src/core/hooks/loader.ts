import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { defineExtension, type Extension, type HookRegistration } from "@earendil-works/pi-durable";

/** A hook module that could not be imported, has no `default` export, or exports something other than hooks. */
export class HookLoadError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "HookLoadError";
  }
}

/** Hook names (constraints): also safe as a file-name prefix. */
const HOOK_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

const isRecord =(v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** What `hook(Task, handlers)` returns: `{ task, handlers }`. */
const isHookRegistration = (v: unknown): v is HookRegistration =>
  isRecord(v) && typeof v.task === "string" && isRecord(v.handlers);

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function toExtension(name: string, value: unknown): Extension {
  const extName = `hook-${name}`;
  if (Array.isArray(value)) {
    const bad = value.findIndex((h) => !isHookRegistration(h));
    if (bad !== -1) throw new HookLoadError(`default export item ${bad} is not a hook(...) registration`);
    return defineExtension({ name: extName, hooks: value as HookRegistration[] });
  }
  if (isRecord(value) && (Array.isArray(value.hooks) || Array.isArray(value.tasks))) {
    if (Array.isArray(value.hooks)) {
      const bad = value.hooks.findIndex((h) => !isHookRegistration(h));
      if (bad !== -1) throw new HookLoadError(`extension hooks[${bad}] is not a hook(...) registration`);
    }
    return { ...(value as unknown as Extension), name: extName };
  }
  throw new HookLoadError(
    "default export must be an array of hook(...) registrations or an extension (defineExtension) with hooks or tasks",
  );
}

/**
 * Write `source` to `<dir>/<name>-<version>.ts` and import it. A unique file per version keeps tsx/vitest/Node from
 * serving a cached older module. On success older `<name>-*.ts` files are removed; on failure the new file is removed.
 */
export async function loadHookModule(name: string, source: string, version: number, dir: string): Promise<Extension> {
  // Checked before any fs call: the name is part of the file path, so it must not escape `dir`.
  if (!HOOK_NAME_RE.test(name)) throw new HookLoadError(`Invalid hook name: ${JSON.stringify(name)}`);
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new HookLoadError(`Invalid hook version for "${name}": ${String(version)}`);
  }
  mkdirSync(dir, { recursive: true });
  const fileName = `${name}-${version}.ts`;
  const file = join(dir, fileName);
  writeFileSync(file, source, "utf8");
  let ext: Extension;
  try {
    let mod: unknown;
    try {
      mod = await import(pathToFileURL(file).href);
    } catch (err) {
      throw new HookLoadError(`hook "${name}" failed to import: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
    if (!isRecord(mod) || !("default" in mod) || mod.default === undefined) {
      throw new HookLoadError(`hook "${name}" has no default export`);
    }
    try {
      ext = toExtension(name, mod.default);
    } catch (err) {
      throw err instanceof HookLoadError ? new HookLoadError(`hook "${name}": ${err.message}`) : err;
    }
  } catch (err) {
    rmSync(file, { force: true });
    throw err;
  }
  const pattern = new RegExp(`^${escapeRegExp(name)}-(\\d+)\\.ts$`);
  for (const entry of readdirSync(dir)) {
    const m = pattern.exec(entry);
    if (m !== null && Number(m[1]) < version) rmSync(join(dir, entry), { force: true });
  }
  return ext;
}
