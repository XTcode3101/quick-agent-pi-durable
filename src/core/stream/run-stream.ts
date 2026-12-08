import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, Cursor, EntryId, EntryRecord, Submission } from "@earendil-works/pi-durable";
import type { LiveEvent, LiveSend } from "./live-hub.ts";
import { EntryMapper, type UiEntry, type UiLive } from "./ui-entries.ts";

const ctx = BACKGROUND_CONTEXT;

export type StreamEvent =
  /** More answer text: all deltas of a run join to `done.text`. */
  | { type: "text"; delta: string }
  /** Sent twice per call: when the model makes it (`result: null`), and when it has its result. */
  | { type: "tool"; name: string; args: unknown; result: string | null; isError: boolean }
  /** The run answered. `text` is all the text of the run, also what came before tool calls. */
  | { type: "done"; text: string }
  /** The run ended without an answer, e.g. `aborted` or `model_error`. */
  | { type: "stopped"; reason: string };

/**
 * Submit and yield what that submission's run produces, and nothing of the runs before or after it.
 *
 * Hub events give the live text, but may lag behind or be folded together, so they are used only while the submission
 * is still `placed` when read after the event arrived: such an event cannot come from a later run. Once the submission
 * settled, the stored entries from its input to its answer are the truth, and whatever was not yielded yet follows.
 *
 * Leaving the iteration unsubscribes; the run goes on.
 */
export async function* streamRun(
  conversation: Conversation,
  subscribe: (send: LiveSend) => Promise<() => void>,
  submit: () => Promise<Submission>,
): AsyncGenerator<StreamEvent, void, undefined> {
  const queue: { event: LiveEvent; data: unknown }[] = [];
  let wake = () => {};
  const unsubscribe = await subscribe((event, data) => {
    // Only the newest of consecutive live states matters.
    if (event === "live" && queue.at(-1)?.event === "live") queue.pop();
    queue.push({ event, data });
    wake();
  });
  try {
    const submission = await submit();
    let ended = false;
    const onEnd = () => {
      ended = true;
      wake();
    };
    const settled = submission.wait(ctx);
    settled.then(onEnd, onEnd);

    const run = new RunOutput();
    while (!ended) {
      const next = queue.shift();
      if (next === undefined) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        continue;
      }
      const record = await submission.status(ctx);
      if (record.status === "queued") continue;
      if (record.status !== "placed" || record.entry === undefined) break;
      yield* run.hubEvent(next.event, next.data, Number(record.entry));
    }

    const record = await settled;
    if (record.entry !== undefined) {
      const mapper = new EntryMapper();
      for await (const entry of runEntries(conversation, record.entry, record.answer)) {
        for (const item of mapper.add(entry)) yield* run.item(item);
      }
    }
    if (record.status === "done") yield { type: "done", text: run.text };
    else yield { type: "stopped", reason: record.reason ?? "unknown" };
  } finally {
    unsubscribe();
  }
}

/** Stored entries after `input` up to `answer`, or, for a run without an answer, up to the next user message. */
async function* runEntries(conversation: Conversation, input: EntryId, answer: EntryId | undefined): AsyncGenerator<EntryRecord> {
  let cursor: Cursor | undefined;
  do {
    const page = await conversation.entries(
      { minEntryId: (Number(input) + 1) as EntryId, ...(answer === undefined ? {} : { maxEntryId: answer }), order: "ascending" },
      100,
      cursor,
      ctx,
    );
    for (const entry of page.items) {
      if (answer === undefined && entry.kind === "pi.user") return;
      yield entry;
    }
    cursor = page.next;
  } while (cursor !== undefined);
}

/** The entry an item belongs to; a tool item's ID is `<entry ID>:<call ID>`. */
const entryOf = (item: UiEntry) => Number(item.id.split(":", 1)[0]);

/** Turns one run's UI items and live states into stream events, each piece once, whichever source shows it first. */
class RunOutput {
  /** Everything yielded as `text`. */
  text = "";
  /** What was yielded of the assistant message still being written. */
  #partial = "";
  /** The run's input was seen, so a live state belongs to the run. */
  #started = false;
  /** Entries of the run were missed: live states would be out of order, so wait for the stored entries. */
  #behind = false;
  /** Items whose text was yielded. */
  readonly #texts = new Set<string>();
  /** Tool item -> whether its result was yielded. */
  readonly #tools = new Map<string, boolean>();

  /** An event that arrived while the run whose input is entry `input` was working, or before it started. */
  *hubEvent(event: LiveEvent, data: unknown, input: number): Generator<StreamEvent> {
    if (event === "entry") {
      yield* this.#items([data as UiEntry], input);
    } else if (event === "live") {
      yield* this.#live(data as UiLive);
    } else if (event === "snapshot") {
      const { entries, live } = data as { entries: UiEntry[]; live: UiLive };
      const complete = entries.some((e) => entryOf(e) === input);
      if (!complete && (this.#started || entries.some((e) => entryOf(e) > input))) this.#behind = true;
      yield* this.#items(entries, input);
      yield* this.#live(live);
    }
  }

  *#items(items: readonly UiEntry[], input: number): Generator<StreamEvent> {
    for (const item of items) {
      if (entryOf(item) === input) this.#started = true;
      else if (entryOf(item) > input && !this.#behind) yield* this.item(item);
    }
  }

  *#live(live: UiLive): Generator<StreamEvent> {
    if (this.#started && !this.#behind && live.partial !== undefined) yield* this.#grow(live.partial);
  }

  /** An item of the run. */
  *item(item: UiEntry): Generator<StreamEvent> {
    if (item.kind === "agent") {
      if (this.#texts.has(item.id)) return;
      this.#texts.add(item.id);
      yield* this.#grow(item.text);
      this.#partial = "";
    } else if (item.kind === "tool" && item.tool !== undefined) {
      const { name, args, result, isError } = item.tool;
      if (!this.#tools.has(item.id)) {
        this.#tools.set(item.id, false);
        yield { type: "tool", name, args, result: null, isError: false };
      }
      if (result !== null && this.#tools.get(item.id) === false) {
        this.#tools.set(item.id, true);
        yield { type: "tool", name, args, result: String(result), isError };
      }
    }
  }

  /** The current message now reads `full`: yield what is new. One that does not continue the last starts over. */
  *#grow(full: string): Generator<StreamEvent> {
    const delta = full.startsWith(this.#partial) ? full.slice(this.#partial.length) : full;
    this.#partial = full;
    if (delta === "") return;
    this.text += delta;
    yield { type: "text", delta };
  }
}
