import { join } from "node:path";
import { createPiDurableHarness, type PiDurableHarness, type PiDurableHarnessOptions } from "../core/harness.ts";
import type { HookModule } from "../core/types.ts";
import { loadAgentConfig } from "../data/agent-config.ts";
import { ConfigStore } from "../data/store.ts";

export interface App {
  config: ConfigStore;
  agent: PiDurableHarness;
  /**
   * Import `source` as hook `name` first; only when that succeeds store it and install (or, when disabled, uninstall)
   * it. Rejects with `HookLoadError` and writes nothing to the DB when the name is invalid or the module fails to load.
   */
  saveHook(name: string, source: string, enabled: boolean): Promise<HookModule>;
  /** Resolves once every config change seen so far has been applied. */
  idle(): Promise<void>;
  close(): Promise<void>;
}

type HarnessReport = Parameters<NonNullable<AppOptions["onReport"]>>[0];

/** The conversation a pi-durable report is about, if it names one. */
function reportConversation(r: HarnessReport): string | null {
  const task = "task" in r ? r.task : undefined;
  if (task !== undefined) return String(task.conversationId);
  if ("conversationId" in r && r.conversationId !== undefined) return String(r.conversationId);
  return null;
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : JSON.stringify(error) ?? String(error);
  return text.slice(0, 2000);
}

/** `dataDir` also holds `config.sqlite`. `provider` is for tests: it replaces the model configured in the store. */
export type AppOptions = Omit<PiDurableHarnessOptions, "config" | "configDir">;

/** The agent configured by `<dataDir>/config.sqlite`; changes to the store apply at once. */
export async function createApp(opts: AppOptions): Promise<App> {
  const onError = opts.onError ?? ((kind, err) => console.error(`[app] applying ${kind} change failed:`, err));
  const config = ConfigStore.open(join(opts.dataDir, "config.sqlite"));
  let agent: PiDurableHarness;
  try {
    const report = opts.onReport ?? ((r) => console.warn("[pi-durable report]", r.kind, r));
    agent = await createPiDurableHarness({
      ...opts,
      // Every report is also kept for the dashboard's logs, by conversation when it names one.
      onReport: (r) => {
        try {
          config.addErrorLog({ at: Date.now(), kind: r.kind, conversationId: reportConversation(r), message: errorText(r.error) });
        } catch (err) {
          console.error("[app] keeping a report failed:", err);
        }
        report(r);
      },
      onError,
      config: () => loadAgentConfig(config),
    });
  } catch (e) {
    config.close();
    throw e;
  }

  const unsubscribe = config.onChange(() => {
    agent
      .reload()
      .catch((err: Error) => onError("config", err))
      .catch(() => undefined); // a failing reporter must not become an unhandled rejection
  });

  let closing: Promise<void> | undefined;
  return {
    config,
    agent,
    async saveHook(name, source, enabled) {
      if (closing !== undefined) throw new Error("App is closed");
      const hook: HookModule = { name, source, enabled, updatedAt: config.reserveHookVersion() };
      // The change this emits reloads behind the save, and finds the version already installed.
      await agent.saveHook(hook, () => void config.upsertHook(hook, hook.updatedAt));
      return hook;
    },
    idle: () => agent.idle(),
    close: () =>
      (closing ??= (async () => {
        unsubscribe();
        try {
          await agent.close();
        } finally {
          config.close();
        }
      })()),
  };
}
