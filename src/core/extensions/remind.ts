import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  defineExtension,
  defineTask,
  defineTool,
  type Extension,
  type Harness,
  type TaskId,
} from "@earendil-works/pi-durable";
import { num, obj, opt, str } from "@earendil-works/pi-schema";

const ctx = BACKGROUND_CONTEXT;

export const REMINDER_TASK = "app.reminder";

/**
 * `conversationId` is kept as a string (the brief's interface); it is the decimal form of the task's own
 * `ConversationId`, which delivery reads from `runtime.conversationId`.
 */
export type ReminderInput = { conversationId: string; message: string; at: number };
type ReminderState = { phase: "wait" } | { phase: "deliver" };

/**
 * Sleeps durably until `at`, then admits `[Reminder] <message>` as a real `input` submission to its conversation. An
 * input (unlike a `write`) starts a `pi.generation` run, so the model answers the reminder and may call tools. On a busy
 * conversation it queues as a follow-up and runs after the current run. The admission and the terminal outcome are one
 * commit, and the request ID is per task, so a restart never delivers twice.
 */
export const ReminderTask = defineTask<ReminderInput, ReminderState, null>({
  name: REMINDER_TASK,
  version: 1,
  initial: () => ({ phase: "wait" }),
  phases: {
    wait: (task, runtime, context) => runtime.sleepUntil(task.input.at, { phase: "deliver" }, context),
    deliver: async (task, runtime, context) => {
      const handle = (await runtime.conversation(runtime.conversationId, context))!;
      await runtime.commit(async (tx) => {
        await handle.admit(tx, {
          type: "input",
          content: `[Reminder] ${task.input.message}`,
          requestId: `reminder:${task.id}`,
        });
        return { status: "terminal", outcome: { status: "completed", result: null } };
      }, context);
    },
  },
  abort: (_task, runtime, context) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

const RemindParameters = obj({
  message: str({ description: "What to remind about; it is sent back to you as a user message when due." }),
  delaySeconds: opt(num({ description: "Fire after this many seconds. Give exactly one of delaySeconds / at." })),
  at: opt(str({ description: "Fire at this ISO 8601 time, e.g. 2026-12-05T18:00:00Z. Give exactly one of delaySeconds / at." })),
});

const error = (text: string) => ({ output: [{ type: "text" as const, text }], isError: true });

export const remindTool = defineTool({
  name: "remind",
  description:
    "Schedule a durable reminder. When it is due, `[Reminder] <message>` arrives as a new user message and you get a " +
    "turn to act on it (you may call tools then). Survives restarts. Give exactly one of delaySeconds or at (ISO 8601).",
  parameters: RemindParameters,
  execute: async (args, api, context) => {
    const hasDelay = args.delaySeconds !== undefined;
    const hasAt = args.at !== undefined;
    if (hasDelay === hasAt) return error("Give exactly one of delaySeconds or at.");
    const now = api.now();
    let at: number;
    if (hasDelay) {
      if (!Number.isFinite(args.delaySeconds)) return error("delaySeconds must be a finite number.");
      at = now + Math.round(args.delaySeconds! * 1000);
    } else {
      at = Date.parse(args.at!);
      if (Number.isNaN(at)) return error(`at is not a valid ISO 8601 time: ${args.at}`);
    }
    if (at <= now) {
      return error(
        `The reminder time ${new Date(at).toISOString()} is not in the future (now is ${new Date(now).toISOString()}).`,
      );
    }
    const input: ReminderInput = { conversationId: String(api.conversationId), message: args.message, at };
    // Conversation-owned and background: the conversation's Stop and idle waits do not reach it.
    const taskId = await api.commit(
      (tx) => tx.createTask(ReminderTask, input, { ownership: { kind: "conversation" }, background: true }),
      context,
    );
    const iso = new Date(at).toISOString();
    return {
      output: [{ type: "text" as const, text: `Reminder ${taskId} set for ${iso}` }],
      details: { taskId: String(taskId), at, message: args.message },
    };
  },
});

/** Registers the tool and the task definition, so pending reminders resume after a restart once installed. */
export const RemindExtension: Extension = defineExtension({
  name: "remind",
  tools: [remindTool],
  tasks: [ReminderTask],
});

export type ReminderInfo = { id: string; conversationId: string; message: string; at: number; status: string };

/** Live (not terminal, not abort-marked) reminders from the task graph, in ID order. */
export async function listReminders(harness: Harness): Promise<ReminderInfo[]> {
  const watch = await harness.watchTaskGraph(ctx);
  const nodes = Object.values(watch.value.tasks);
  await watch.stop();
  const out: ReminderInfo[] = [];
  for (const node of nodes) {
    if (node.kind !== REMINDER_TASK || node.abortRequested) continue;
    const record = await harness.getTask(node.id, ctx);
    if (record === undefined || record.state.status === "terminal") continue;
    const input = record.input as ReminderInput;
    out.push({
      id: String(node.id),
      conversationId: input.conversationId,
      message: input.message,
      at: input.at,
      status: node.state.status,
    });
  }
  return out.sort((a, b) => Number(a.id) - Number(b.id));
}

/** Abort a live reminder and wait until it is terminal. False when `id` is not a live reminder. */
export async function cancelReminder(harness: Harness, id: string): Promise<boolean> {
  if (!/^\d+$/.test(id)) return false;
  const taskId = Number(id) as TaskId;
  const record = await harness.getTask(taskId, ctx);
  if (record === undefined || record.kind !== REMINDER_TASK) return false;
  if (record.state.status === "terminal" || record.abortRequested) return false;
  await harness.abortTask(taskId, ctx);
  await harness.waitForTask(taskId, ctx);
  return true;
}
