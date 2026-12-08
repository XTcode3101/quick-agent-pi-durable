import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Extension } from "@earendil-works/pi-durable";
import type { HookModule } from "../types.ts";
import { HookLoadError, loadHookModule } from "./loader.ts";

const extensionName = (hook: string) => `hook-${hook}`;

/**
 * Keeps the installed hook extensions (`hook-<name>`) in step with configuration. Not serialized: the caller runs
 * `reconcile` and `save` one at a time, so an older hook version never lands over a newer one.
 */
export class HookManager {
  readonly #install: (e: Extension) => void;
  readonly #uninstall: (name: string) => void;
  readonly #dir: string;
  readonly #report: (err: unknown) => void;
  /** Hook name -> the version currently installed, and its extension (to roll back to). */
  readonly #installed = new Map<string, { version: number; ext: Extension }>();
  /** Hook name -> last version tried (installed or failed), so a broken version is not retried on every change. */
  readonly #tried = new Map<string, number>();

  constructor(
    install: (e: Extension) => void,
    uninstall: (name: string) => void,
    dir: string,
    report: (err: unknown) => void,
  ) {
    this.#install = install;
    this.#uninstall = uninstall;
    this.#dir = dir;
    this.#report = report;
  }

  /**
   * Install the enabled hooks and remove the others. Idempotent: keyed by name + `updatedAt`. A failed load or install
   * is reported and keeps the previously installed version.
   */
  async reconcile(hooks: readonly HookModule[]): Promise<void> {
    const wanted = new Map(hooks.filter((h) => h.enabled).map((h) => [h.name, h]));
    for (const name of [...this.#installed.keys()]) if (!wanted.has(name)) this.#remove(name);
    for (const name of [...this.#tried.keys()]) if (!wanted.has(name)) this.#tried.delete(name);
    for (const h of wanted.values()) {
      if (this.#installed.get(h.name)?.version === h.updatedAt || this.#tried.get(h.name) === h.updatedAt) continue;
      this.#tried.set(h.name, h.updatedAt);
      try {
        this.#add(h.name, await loadHookModule(h.name, h.source, h.updatedAt, this.#dir), h.updatedAt);
      } catch (err) {
        this.#report(err);
      }
    }
  }

  /**
   * Load, then install (or, when disabled, uninstall), then `persist`. A load or install error throws `HookLoadError`
   * and persists nothing; an error from `persist` is rethrown. Either way the previous version stays installed.
   */
  async save(hook: HookModule, persist: () => void | Promise<void>): Promise<void> {
    const { name, updatedAt: version } = hook;
    const ext = await loadHookModule(name, hook.source, version, this.#dir);
    const previous = this.#installed.get(name);
    try {
      if (hook.enabled) this.#add(name, ext, version);
      else this.#remove(name);
      await persist();
    } catch (err) {
      if (previous !== undefined) this.#add(name, previous.ext, previous.version);
      else this.#remove(name);
      rmSync(join(this.#dir, `${name}-${version}.ts`), { force: true });
      throw err;
    }
    if (hook.enabled) this.#tried.set(name, version);
    else this.#tried.delete(name);
  }

  /** Install, mapping registry validation errors (task/tool/section clashes) to `HookLoadError`. */
  #add(name: string, ext: Extension, version: number): void {
    try {
      this.#install(ext);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new HookLoadError(`hook "${name}" failed to install: ${reason}`, { cause: err });
    }
    this.#installed.set(name, { version, ext });
  }

  #remove(name: string): void {
    if (!this.#installed.has(name)) return;
    this.#uninstall(extensionName(name));
    this.#installed.delete(name);
  }
}
