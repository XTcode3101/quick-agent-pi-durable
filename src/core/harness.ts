import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, type Models } from "@earendil-works/pi-ai";
import {
  type Conversation,
  createRegistry,
  type Cursor,
  type Extension,
  Harness,
  type HarnessOptions,
  type LiveState,
  type Registry,
  type Storage,
  type Submission,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { readConfigDir } from "./config-dir.ts";
import { buildCodingToolsExtension } from "./extensions/coding-tools.ts";
import { buildContextExtension } from "./extensions/context.ts";
import { RemindExtension } from "./extensions/remind.ts";
import { WaitingExtension } from "./extensions/waiting.ts";
import { HookManager } from "./hooks/manager.ts";
import { type McpConnect, McpManager } from "./mcp/manager.ts";
import { CUSTOM_PROVIDER, setModel } from "./model.ts";
import { mergeSkillEnv } from "./skills/env.ts";
import { materializeSkills } from "./skills/materialize.ts";
import { LiveHub, type LiveSend, parseConversationId, UnknownConversationError } from "./stream/live-hub.ts";
import { type StreamEvent, streamRun } from "./stream/run-stream.ts";
import { textOf } from "./stream/ui-entries.ts";
import { type AgentConfig, CODING_TOOLS, type HookModule, type ModelConfig } from "./types.ts";

/** The configuration, or a function giving the current one. A function is called often: on every request and reload. */
export type ConfigSource = Partial<AgentConfig> | (() => Partial<AgentConfig>);

/** The part of the configuration that could not be applied; `config` is a file in `configDir`. */
export type ErrorKind = "config" | "skills" | "hooks" | "mcp" | "model";

export interface PiDurableHarnessOptions {
  /** Where the core writes: `session.sqlite` (unless `storage` is given), `skills/` and `hooks/`. */
  dataDir: string;
  /** Read at start and on `reload()`: `AGENTS.md`, `skills/<dir>/SKILL.md`, `hooks/<name>.ts`, `mcp.json`. */
  configDir?: string;
  /** Each field that is not undefined overrides the one from `configDir`. */
  config?: ConfigSource;
  /** Working directory of the coding tools. Default `process.cwd()`. */
  workspaceDir?: string;
  /** Installed after the built-in `remind`, `waiting` and `context`. */
  extensions?: Extension[];
  /** Run this model instead of `config.model`, e.g. one that is not OpenAI-compatible. */
  provider?: { models: Models; model: { provider: string; modelId: string } };
  /** Durable storage; defaults to SQLite at `<dataDir>/session.sqlite`. */
  storage?: Storage;
  now?: () => number;
  setTimer?: HarnessOptions["setTimer"];
  /** pi-durable reports (task failures, hook errors at run time). Defaults to `console.warn`. */
  onReport?: HarnessOptions["onReport"];
  /** A part of the configuration failed to apply; the agent keeps running. Defaults to `console.error`. */
  onError?: (kind: ErrorKind, err: Error) => void;
  /** MCP connector, for tests; defaults to stdio/HTTP. */
  mcpConnect?: McpConnect;
  /** How long `close()` waits for MCP connections to shut down (a hung connect never settles). Default 5000. */
  mcpCloseTimeoutMs?: number;
}

export interface SendOptions {
  /** Default: the root conversation. */
  conversationId?: string;
  /** Sending the same one again finds the first submission instead of adding another. */
  requestId?: string;
}

export interface PiDurableHarness {
  /** The pi-durable Harness, for what this interface does not offer. */
  raw: Harness;
  registry: Registry;
  /** The storage `raw` runs on, for read-only scans. */
  storage: Storage;
  hasModel(): boolean;
  /** Create an ownerless conversation and return its ID. */
  createConversation(): Promise<string>;
  /** The conversation `id`, or the root one. Rejects with `UnknownConversationError`. */
  conversation(id?: string): Promise<Conversation>;
  /** Submit user input; a busy conversation queues it. */
  send(content: string, opts?: SendOptions): Promise<Submission>;
  /** Send, wait, and return the final answer's text. Rejects with the reason when the run ends without one. */
  ask(content: string, opts?: SendOptions): Promise<string>;
  /** Send (when iteration starts) and yield that run's output. Leaving the loop does not stop the run. */
  stream(content: string, opts?: SendOptions): AsyncIterable<StreamEvent>;
  /** Follow a whole conversation, for UIs; see `LiveHub.subscribe`. Resolves with the unsubscribe function. */
  subscribe(conversationId: string, from: string | undefined, send: LiveSend): Promise<() => void>;
  /**
   * Stop the running answer and withdraw queued messages. Reminders and `waiting` tools go on, unless `background` is
   * set: then all work of the conversation ends, background work included.
   */
  abort(opts?: { conversationId?: string; background?: boolean }): Promise<void>;
  install(ext: Extension): void;
  uninstall(name: string): void;
  /**
   * Read `configDir` and the configuration again and apply them; with `config`, that replaces the source. Rejects, and
   * changes nothing, when the source throws. Parts that fail to apply go to `onError`. Does not wait for MCP.
   */
  reload(config?: ConfigSource): Promise<void>;
  /**
   * Load and install `hook` (uninstall it when disabled), then call `persist`. Rejects with `HookLoadError`, without
   * calling `persist`, when it fails to load or install. On any error the previous version stays installed. `persist`
   * must make the configuration include the hook, or the next reload removes it. It is awaited while the queue is held:
   * it may request a `reload`, but must not await `reload`, `saveHook` or `idle`.
   */
  saveHook(hook: HookModule, persist: () => void | Promise<void>): Promise<void>;
  mcpStatus(): ReturnType<McpManager["status"]>;
  /** Resolves once every `reload` and `saveHook` requested so far has finished. */
  idle(): Promise<void>;
  close(): Promise<void>;
}

const ctx = BACKGROUND_CONTEXT;
const toError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

/** An agent with durable conversations, extensions, hooks, MCP and skills; needs no server and no config database. */
export async function createPiDurableHarness(opts: PiDurableHarnessOptions): Promise<PiDurableHarness> {
  const { configDir, provider } = opts;
  mkdirSync(opts.dataDir, { recursive: true });
  if (configDir !== undefined && ["", "skills", "hooks"].some((d) => samePath(join(configDir, d), join(opts.dataDir, d)))) {
    throw new Error("configDir must not share skills or hooks with dataDir: the agent writes and deletes files there");
  }
  const skillsDir = join(opts.dataDir, "skills");

  const onError =
    opts.onError ?? ((kind: ErrorKind, err: Error) => console.error(`[agent] applying ${kind} failed:`, err));
  const report = (kind: ErrorKind, err: unknown) => {
    try {
      onError(kind, toError(err));
    } catch {
      /* a failing reporter must not stop the rest of the configuration */
    }
  };

  // Configuration: `configDir` as last read, overridden per field by the source as it is now.
  let source: ConfigSource = opts.config ?? {};
  let fromDir: Partial<AgentConfig> = {};
  const readDir = () => (configDir === undefined ? {} : readConfigDir(configDir, (err) => report("config", err)));
  const currentConfig = () => mergeConfig(fromDir, source);

  const registry = createRegistry();
  const install = (ext: Extension) => registry.install(ext);
  // Registry.uninstall takes an Extension and removes by its `name`.
  const uninstall = (name: string) => registry.uninstall({ name });
  const hooks = new HookManager(install, uninstall, join(opts.dataDir, "hooks"), (err) => report("hooks", err));

  const customModels = createModels();
  let modelRef = provider?.model;
  /** The registered model, and the one it replaced: that stays registered until the conversations have moved. */
  let current: ModelConfig | undefined;
  let stale: ModelConfig | undefined;
  /** Whether stored conversations still need pointing at `modelRef`; cleared only when that fully succeeded. */
  let modelMoved = false;
  const applyModel = (model: ModelConfig | undefined) => {
    if (provider !== undefined) return;
    const replaced = model?.modelId !== current?.modelId;
    const keep = replaced ? (current ?? stale) : stale;
    setModel(customModels, model, keep);
    if (replaced) modelMoved = true;
    if (replaced) stale = keep;
    current = model;
    modelRef = model && { provider: CUSTOM_PROVIDER, modelId: model.modelId };
  };

  let codingTools: string | undefined;
  const applyCodingTools = (names: AgentConfig["codingTools"]) => {
    const key = JSON.stringify(names);
    if (key === codingTools) return;
    install(buildCodingToolsExtension(names));
    codingTools = key;
  };

  /** Apply everything but MCP. Instructions need nothing: the `context` sections read them per request. */
  const apply = async (config: AgentConfig) => {
    applyCodingTools(config.codingTools);
    try {
      applyModel(config.model);
    } catch (err) {
      report("model", err);
    }
    await materializeSkills(config.skills, skillsDir).catch((err) => report("skills", err));
    await hooks.reconcile(config.hooks);
  };

  // Everything is installed before the Harness opens, so work it resumes already runs under the configured hooks.
  fromDir = readDir();
  const initial = currentConfig();
  applyCodingTools(initial.codingTools); // first in the registry, hooks last
  for (const ext of [RemindExtension, WaitingExtension, buildContextExtension(currentConfig, skillsDir)]) install(ext);
  for (const ext of opts.extensions ?? []) install(ext);
  await apply(initial);

  const storage = opts.storage ?? (await openNodeSqliteStorage(join(opts.dataDir, "session.sqlite")));
  let raw: Harness;
  try {
    raw = await Harness.open(
      storage,
      {
        models: provider?.models ?? customModels,
        registry,
        env: ({ cwd }) =>
          new NodeExecutionEnv({
            cwd: cwd ?? opts.workspaceDir ?? process.cwd(),
            shellEnv: { ...process.env, ...mergeSkillEnv(currentConfig().skills).env },
          }),
        now: opts.now,
        setTimer: opts.setTimer,
        onReport: opts.onReport ?? ((r) => console.warn("[pi-durable report]", r.kind, r)),
      },
      ctx,
    );
  } catch (e) {
    if (opts.storage === undefined) await storage.close(ctx).catch(() => undefined);
    throw e;
  }
  /** Point every ownerless conversation at the current model, then drop the model it replaced. */
  const repoint = async () => {
    const wanted = modelRef;
    let failed = false;
    let cursor: Cursor | undefined;
    do {
      const page = await storage.scanConversations({}, 100, cursor, ctx);
      for (const record of page.items) {
        if (record.owner !== undefined) continue;
        try {
          const target = await raw.conversation(record.id, ctx);
          const model = (await target?.agent(ctx))?.model;
          if (target === undefined || (model?.provider === wanted?.provider && model?.modelId === wanted?.modelId)) {
            continue;
          }
          await target.configure({ model: wanted ?? null }, ctx);
        } catch (err) {
          failed = true;
          report("model", err);
        }
      }
      cursor = page.next;
    } while (cursor !== undefined);
    if (failed || modelRef !== wanted) return;
    modelMoved = false;
    stale = undefined;
    if (provider === undefined) setModel(customModels, current);
  };
  // Conversations keep the model they were created with: point them at the current one before work resumes.
  try {
    await repoint();
  } catch (err) {
    report("model", err);
  }
  raw.resume();
  const hub = new LiveHub(raw);

  // MCP stays off the queue and startup: McpManager.sync serializes itself, and a connect may hang.
  const mcp = new McpManager(install, uninstall, opts.mcpConnect);
  const syncMcp = (config: AgentConfig) => {
    mcp.sync(config.mcpServers).catch((err) => report("mcp", err));
  };
  syncMcp(initial);

  // `reload` and `saveHook` run one at a time, and read the configuration only when it is their turn: a reload behind a
  // saveHook sees the saved hook.
  let queue: Promise<void> = Promise.resolve();
  let closing: Promise<void> | undefined;
  const enqueue = <T>(job: () => Promise<T>): Promise<T> => {
    if (closing !== undefined) return Promise.reject(new Error("Agent is closed"));
    const run = queue.then(job);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  const idle = async () => {
    // A job may enqueue more (a saveHook's `persist` may ask for a reload); wait until the queue stops moving.
    for (;;) {
      const current = queue;
      await current;
      if (queue === current) return;
    }
  };

  const newAgent = () => (modelRef === undefined ? {} : { agent: { model: modelRef } });
  const conversation = async (id?: string): Promise<Conversation> => {
    if (id === undefined) return raw.root(ctx, newAgent());
    const parsed = parseConversationId(id);
    const found = parsed === undefined ? undefined : await raw.conversation(parsed, ctx);
    if (found === undefined) throw new UnknownConversationError(id);
    return found;
  };
  const submit = (target: Conversation, content: string, requestId: string | undefined) =>
    target.submit({ type: "input", content, ...(requestId === undefined ? {} : { requestId }) }, ctx);

  /** Whether the newest run really ended as aborted (a run that finished by itself leaves no such failure). */
  const endedAborted = async (target: Conversation) => {
    const watch = await target.watch(ctx);
    const reason = (watch.value.docs["pi.live"] as LiveState | undefined)?.runFailure?.reason;
    await watch.stop().catch(() => undefined);
    return reason === "aborted";
  };
  const aborting = new Map<string, Promise<void>>();
  /** Abort; when a run was active, leave a display-only `app.stopped` entry (the model never sees it). */
  const stop = async (target: Conversation) => {
    const watch = await target.watch(ctx);
    const wasRunning = (watch.value.docs["pi.live"] as LiveState | undefined)?.run !== undefined;
    await watch.stop().catch(() => undefined);
    await target.abort(ctx);
    // Inputs that arrived while waiting for idle were not withdrawn by the first call.
    await target.abort(ctx);
    if (wasRunning && (await endedAborted(target))) await target.submit({ type: "write", entry: { kind: "app.stopped", data: { at: (opts.now ?? Date.now)() } } }, ctx);
  };

  const close = async () => {
    await idle();
    await hub.close();
    try {
      await raw.close(ctx);
    } finally {
      await closeWithin(mcp.close(), opts.mcpCloseTimeoutMs ?? 5000).catch((err) => report("mcp", err));
    }
  };

  return {
    raw,
    registry,
    storage,
    hasModel: () => modelRef !== undefined,
    async createConversation() {
      const created = await raw.createConversation({ ownership: { kind: "ownerless" }, ...newAgent() }, ctx);
      return String(created.id);
    },
    conversation,
    send: async (content, o = {}) => submit(await conversation(o.conversationId), content, o.requestId),
    async ask(content, o = {}) {
      const target = await conversation(o.conversationId);
      return answerOf(target, await submit(target, content, o.requestId));
    },
    async *stream(content, o = {}) {
      const target = await conversation(o.conversationId);
      yield* streamRun(
        target,
        (send) => hub.subscribe(String(target.id), undefined, send),
        () => submit(target, content, o.requestId),
      );
    },
    subscribe: (id, from, send) => hub.subscribe(id, from, send),
    abort: async (o = {}) => {
      const target = await conversation(o.conversationId);
      const key = String(target.id);
      // Concurrent stops share one abort, so a stopped run gets one marker.
      let running = aborting.get(key);
      if (running === undefined) {
        running = stop(target).finally(() => aborting.delete(key));
        aborting.set(key, running);
      }
      // Not part of the shared stop: a caller that joined an ordinary stop in flight still gets its background abort.
      // It starts now, so the background work is marked even while the ordinary stop waits for a tool that ignores its signal.
      const background = o.background === true ? target.abort(ctx, { background: true }) : undefined;
      await Promise.all([running, background]);
      // Inputs that arrived while the stop waited for idle (or that a joined stop never saw) are still queued,
      // and with `background` such an input may have left a reminder or other background work.
      await target.abort(ctx, { background: o.background === true });
      hub.broadcast(key, "aborted", {});
    },
    install,
    uninstall,
    reload: (next) =>
      enqueue(async () => {
        const dir = readDir();
        const config = mergeConfig(dir, next ?? source); // throws before anything changed
        fromDir = dir;
        source = next ?? source;
        syncMcp(config);
        await apply(config);
        if (modelMoved) await repoint().catch((err) => report("model", err));
      }),
    saveHook: (hook, persist) => enqueue(() => hooks.save(hook, persist)),
    mcpStatus: () => mcp.status(),
    idle,
    close: () => (closing ??= close()),
  };
}

/** Whether both exist and are the same directory, also through links or, on Windows, another letter case. */
function samePath(a: string, b: string): boolean {
  // Only the native variant gives the case stored on disk.
  return existsSync(a) && existsSync(b) && realpathSync.native(a) === realpathSync.native(b);
}

function mergeConfig(dir: Partial<AgentConfig>, source: ConfigSource): AgentConfig {
  const config = typeof source === "function" ? source() : source;
  return {
    instructions: config.instructions ?? dir.instructions ?? "",
    skills: config.skills ?? dir.skills ?? [],
    mcpServers: config.mcpServers ?? dir.mcpServers ?? [],
    hooks: config.hooks ?? dir.hooks ?? [],
    codingTools: config.codingTools ?? dir.codingTools ?? [...CODING_TOOLS],
    model: config.model ?? dir.model,
  };
}

/** Wait for the submission and return its answer's text; throws with the reason when there is none. */
async function answerOf(conversation: Conversation, submission: Submission): Promise<string> {
  const settled = await submission.wait(ctx);
  if (settled.status !== "done" || settled.answer === undefined) {
    const detail = settled.detail === undefined ? "" : `: ${JSON.stringify(settled.detail)}`;
    throw new Error(`Submission unanswered (${settled.reason ?? "unknown"})${detail}`);
  }
  const range = { minEntryId: settled.answer, maxEntryId: settled.answer };
  const page = await conversation.entries(range, 1, undefined, ctx);
  return textOf(page.items[0]?.model?.find((m) => m.role === "assistant")?.content);
}

/** Wait for `p`, but give up (rejecting) after `ms`; a pending MCP connect never settles. */
function closeWithin(p: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`MCP close timed out after ${ms} ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}
