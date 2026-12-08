import type { JsonValue } from "@earendil-works/chord/json";
import {
  defineExtension,
  defineTask,
  defineTool,
  type Extension,
  type JsonObject,
  NestedCallDoc,
  type NestedToolExecutionResult,
  type TaskId,
  ToolTask,
  type ToolTaskInput,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";

export const WAITING_REPORTER_TASK = "app.waiting-reporter";

/** Key of the reporter's nested call, in its `NestedCallDoc` family and in the call ID `waiting:<taskId>/run`. */
const RUN_KEY = "run";

/** `conversationId` is the decimal form of the reporter's own conversation, which delivery reads from the runtime. */
export type WaitingInput = { conversationId: string; tool: string; arguments: JsonObject; message: string };
type WaitingState = { phase: "start" } | { phase: "report"; call: TaskId };

/**
 * Runs `tool` in the background, then admits `<message>\n\n[Result of <tool>]\n<result>` as a real `input` submission
 * to its conversation, which starts a `pi.generation` run (queued as a follow-up while the conversation is busy).
 *
 * A task runtime has no `executeTool()`, and a tool's nested calls are aborted when the tool returns, so the reporter
 * starts the nested call itself, the way `api.executeTool()` does: one commit creates a `pi.tool` task (`ToolTask`,
 * input kind `nested`, key `run`) owned by the reporter plus the reporter's `NestedCallDoc` entry it settles into, and
 * the reporter waits on it holding no process. The nested call resolves, validates and runs hooks like any tool call;
 * an unknown tool or a failure becomes an error result, never a throw. The admission and the terminal outcome are one
 * commit with request ID `waiting:<taskId>`, so a restart never reports twice.
 */
export const WaitingReporterTask = defineTask<WaitingInput, WaitingState, null>({
  name: WAITING_REPORTER_TASK,
  version: 1,
  initial: () => ({ phase: "start" }),
  phases: {
    start: (task, runtime, context) =>
      runtime.commit(async (tx) => {
        const member = await tx.doc(NestedCallDoc, task.id, RUN_KEY, null);
        let call = member.taskId;
        if (call === undefined) {
          const input: ToolTaskInput = {
            kind: "nested",
            parent: task.id,
            parentCallId: `waiting:${task.id}`,
            key: RUN_KEY,
            call: {
              type: "toolCall",
              id: `waiting:${task.id}/${RUN_KEY}`,
              name: task.input.tool,
              arguments: task.input.arguments,
            },
            // No `pi.live` slot exists for it: nothing would remove one, since the reporter is not a tool call.
            progress: false,
          };
          call = await tx.createTask(ToolTask, input, { ownership: { kind: "task", taskId: task.id } });
          member.kind = "nested";
          member.taskId = call;
        }
        return { status: "waiting", checkpoint: { phase: "report", call }, on: [call], policy: "allSettled" };
      }, context),
    report: async (task, runtime, context) => {
      const handle = (await runtime.conversation(runtime.conversationId, context))!;
      await runtime.commit(async (tx) => {
        const stored = (await tx.doc(NestedCallDoc, task.id, RUN_KEY, null)).result as
          | NestedToolExecutionResult
          | undefined;
        const body = stored === undefined ? "Error: the tool ended without a result" : resultText(stored);
        await handle.admit(tx, {
          type: "input",
          content: `${task.input.message}\n\n[Result of ${task.input.tool}]\n${body}`,
          requestId: `waiting:${task.id}`,
        });
        return { status: "terminal", outcome: { status: "completed", result: null } };
      }, context);
    },
  },
  abort: (_task, runtime, context) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

/** The result as text for the model: the tool's value, its error diagnostics, and `Error: ` first on an error. */
export function resultText(result: NestedToolExecutionResult): string {
  const parts: string[] = [];
  const value = result.structuredOutput;
  let exitCode: number | undefined;
  if (typeof value === "string") parts.push(value);
  else if (isBashOutput(value)) {
    parts.push(value.output);
    exitCode = value.exitCode;
  } else if (value !== undefined) parts.push(JSON.stringify(value, null, 2));
  if (exitCode !== undefined && exitCode !== 0) parts.push(`(exit code ${exitCode})`);
  const errors = result.diagnostics.filter((d) => d.severity === "error").map((d) => d.message);
  for (const message of errors) if (!parts.includes(message)) parts.push(message);
  let text = parts.join("\n").trim();
  if (text === "") text = result.isError ? "the tool failed without output" : "(no output)";
  return result.isError ? `Error: ${text}` : text;
}

function isBashOutput(value: JsonValue | undefined): value is { output: string; exitCode?: number } {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { output?: unknown }).output === "string"
  );
}

const WaitingParameters = obj({
  tool: str({
    description: "Exact name of one of your available tools to run in the background, e.g. \"bash\" (not `waiting`).",
  }),
  arguments: obj({}, { open: true, description: "Arguments for that tool, e.g. {\"command\": \"npm test\"} for bash." }),
  message: str({
    description: "Message sent back to you, followed by the tool's result, when the tool finishes.",
  }),
});

const error = (text: string) => ({ output: [{ type: "text" as const, text }], isError: true });

export const waitingTool = defineTool({
  name: "waiting",
  description:
    "Run another tool in the background and return at once. When it finishes, a new user message arrives: your " +
    "`message`, then `[Result of <tool>]` and the tool's result, and you get a turn to act on it. Use it for slow " +
    "commands (builds, tests, long scripts) so you can keep answering meanwhile. `tool` must be the exact name of " +
    "one of your available tools (e.g. \"bash\").",
  parameters: WaitingParameters,
  // Only the model may call it: a nested `waiting` would be a reporter starting reporters.
  callers: ["model"],
  execute: async (args, api, context) => {
    if (args.tool === "waiting") return error("waiting cannot run the waiting tool itself.");
    // Validate now, not in the background: a hallucinated name gets an immediate error listing the real ones.
    const available = (await api.agent(context)).callable.map((t) => t.name).filter((n) => n !== "waiting");
    if (!available.includes(args.tool)) {
      return error(`Unknown tool "${args.tool}". Available: ${available.join(", ")}`);
    }
    const input: WaitingInput = {
      conversationId: String(api.conversationId),
      tool: args.tool,
      arguments: args.arguments as JsonObject,
      message: args.message,
    };
    // Conversation-owned and background: the conversation's Stop and idle waits do not reach it.
    const taskId = await api.commit(
      (tx) => tx.createTask(WaitingReporterTask, input, { ownership: { kind: "conversation" }, background: true }),
      context,
    );
    return {
      output: [
        {
          type: "text" as const,
          text: `Started ${args.tool} in background (${taskId}); you'll get a message when it finishes.`,
        },
      ],
      details: { taskId: String(taskId), tool: args.tool },
    };
  },
});

/** Registers the tool and the reporter task, so pending reporters resume after a restart once installed. */
export const WaitingExtension: Extension = defineExtension({
  name: "waiting",
  tools: [waitingTool],
  tasks: [WaitingReporterTask],
});
