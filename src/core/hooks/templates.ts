/** Starter hook modules, in the standard pi-durable format, shown in the hooks editor. */
export const HOOK_TEMPLATES: Array<{ id: string; title: string; source: string }> = [
  {
    id: "block-dangerous-bash",
    title: "Block dangerous bash commands (rm -rf, mkfs)",
    source: `import { hook, ToolTask } from "@earendil-works/pi-durable";

const DANGEROUS = [/\\brm\\s+-[a-zA-Z]*r[a-zA-Z]*f|\\brm\\s+-[a-zA-Z]*f[a-zA-Z]*r/, /\\bmkfs\\b/];

export default [
  hook(ToolTask, {
    beforeTool: (call) => {
      if (call.name !== "bash") return undefined;
      const command = String((call.arguments as { command?: unknown }).command ?? "");
      return DANGEROUS.some((re) => re.test(command))
        ? { block: "Blocked by hook: dangerous command (rm -rf / mkfs)" }
        : undefined;
    },
  }),
];
`,
  },
  {
    id: "log-tool-calls",
    title: "Log every tool call with its duration",
    source: `import { hook, ToolTask } from "@earendil-works/pi-durable";

// Start times by tool call id. In memory only: a call that spans a restart logs no duration.
const started = new Map<string, number>();

export default [
  hook(ToolTask, {
    beforeTool: (call) => {
      started.set(call.id, Date.now());
      return undefined;
    },
    afterTool: (call, result) => {
      const start = started.get(call.id);
      started.delete(call.id);
      const ms = start === undefined ? "?" : String(Date.now() - start);
      console.log(\`[hook] tool \${call.name} took \${ms} ms\${result.isError ? " (error)" : ""}\`);
      return undefined;
    },
  }),
];
`,
  },
  {
    id: "continue-after-run",
    title: "Ask the agent to continue once after it answers",
    source: `import { defineDoc, defineExtension, defineTask, GenerationTask, hook, hookTask } from "@earendil-works/pi-durable";

const MAX_CONTINUES = 1;
const PROMPT = "Check your answer: if anything is left unfinished, keep working on it; otherwise confirm you are done.";

// Per-conversation counter: how many times this hook sent the agent back.
const Counter = defineDoc<{ continued: number }>({
  kind: "hook.continue-after-run.counter",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ continued: 0 }),
  checkpointWhen: () => true,
});

// Hooks cannot commit, so a task bumps the counter and returns the continuation in one commit
// (a YieldDecision): a crash can never continue twice.
const ContinueOnce = defineTask<null, { phase: "decide" }, { continue?: string }>({
  name: "hook.continue-after-run.decide",
  version: 1,
  initial: () => ({ phase: "decide" }),
  phases: {
    decide: async (_task, runtime, context) => {
      await runtime.commit(async (tx) => {
        const doc = await tx.doc(Counter, runtime.conversationId);
        if (doc.continued >= MAX_CONTINUES) {
          return { status: "terminal", outcome: { status: "completed", result: {} } };
        }
        doc.continued += 1;
        return { status: "terminal", outcome: { status: "completed", result: { continue: PROMPT } } };
      }, context);
    },
  },
  abort: (_task, runtime, context) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

export default defineExtension({
  name: "continue-after-run",
  tasks: [ContinueOnce],
  hooks: [
    hook(GenerationTask, {
      onYield: async (_answer, api, context) => {
        const doc = await api.snapshot(Counter, api.conversationId, context);
        if ((doc?.continued ?? 0) >= MAX_CONTINUES) return undefined;
        return { kind: "tasks", tasks: [hookTask(ContinueOnce, null)] };
      },
    }),
  ],
});
`,
  },
];
