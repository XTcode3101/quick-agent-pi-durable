import type { EntryRecord, LiveState } from "@earendil-works/pi-durable";

/** One transcript item as the UIs render it. */
export type UiEntry = {
  /** Unique per item: the entry ID, or `<assistant entry ID>:<call ID>` for a tool item. Clients upsert by it. */
  id: string;
  kind: "user" | "agent" | "system" | "tool";
  role: "user" | "assistant" | "system" | "tool";
  author: string;
  text: string;
  createdAt: number;
  tool?: { name: string; args: unknown; result: unknown; isError: boolean };
};

export type UiLive = {
  busy: boolean;
  partial?: string;
  tools: { callId: string; name: string; args: unknown; output?: string; status: string }[];
};

const AUTHOR_RE = /^\[([^\]\n]{1,40})\]: ([\s\S]*)$/;

type Block = { type?: string; text?: unknown; id?: unknown; name?: unknown; arguments?: unknown };
type Msg = { role?: string; content?: unknown; timestamp?: unknown; toolCallId?: unknown; toolName?: unknown; isError?: unknown; stopReason?: unknown; errorMessage?: unknown };

function blocks(content: unknown): Block[] {
  return Array.isArray(content) ? (content as Block[]) : [];
}

export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  return blocks(content)
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("");
}

const timeOf = (m: Msg | undefined) => (typeof m?.timestamp === "number" ? m.timestamp : 0);

/**
 * Who wrote a user message, and the text shown. A `[name]: ` prefix always means that user. Otherwise an entry a task
 * admitted (`byTaskId`: a reminder, a waiting report) is a system message, and anything else is plain user input. The
 * text never decides "system", so a user cannot spoof one.
 */
export function userItem(id: string, content: string, createdAt: number, byTask = false): UiEntry {
  const m = AUTHOR_RE.exec(content);
  if (m) return { id, kind: "user", role: "user", author: m[1]!, text: m[2]!, createdAt };
  if (byTask) return { id, kind: "system", role: "user", author: "system", text: content, createdAt };
  return { id, kind: "user", role: "user", author: "user", text: content, createdAt };
}

/** Most tool calls an `EntryMapper` remembers for results that arrive later, or for another mapper's lookups. */
const KNOWN_CALLS = 2_000;

/**
 * Turns durable entries into UI items, in order. Stateful: an assistant tool call becomes a `tool` item, and the
 * matching tool result later updates that same item (same `id`) instead of adding one.
 */
export class EntryMapper {
  /** Call ID -> its tool item without a result, for every call seen (bounded, oldest dropped first). */
  #known = new Map<string, UiEntry>();
  readonly #fallback: ((callId: string) => UiEntry | undefined) | undefined;

  /** `fallback` finds a call this mapper did not see (a resume snapshot asks the room's mapper). */
  constructor(fallback?: (callId: string) => UiEntry | undefined) {
    this.#fallback = fallback;
  }

  /** The tool item (without its result) of a call this mapper saw. */
  knownCall(callId: string): UiEntry | undefined {
    return this.#known.get(callId);
  }

  /** Arguments of a call, for the live tool slots (which do not carry them). */
  argsOf(callId: string): unknown {
    return this.#known.get(callId)?.tool?.args;
  }

  /** Learn from entries the caller will not show (before a resume point), so their calls' results still upsert. */
  seed(entries: readonly EntryRecord[]): void {
    for (const e of entries) this.add(e);
  }

  /** The items to add or replace for `entry`, in order. */
  add(entry: EntryRecord): UiEntry[] {
    const id = String(entry.id);
    const m = entry.model?.[0] as Msg | undefined;
    switch (entry.kind) {
      case "pi.user":
        return m === undefined ? [] : [userItem(id, textOf(m.content), timeOf(m), entry.byTaskId !== undefined)];
      case "pi.assistant": {
        if (m === undefined) return [];
        const createdAt = timeOf(m);
        const out: UiEntry[] = [];
        const text = textOf(m.content);
        const calls = blocks(m.content).filter((b) => b?.type === "toolCall");
        for (const call of calls) {
          const callId = String(call.id);
          const item: UiEntry = {
            id: `${id}:${callId}`,
            kind: "tool",
            role: "assistant",
            author: "agent",
            text: "",
            createdAt,
            tool: { name: String(call.name), args: call.arguments ?? {}, result: null, isError: false },
          };
          this.#known.delete(callId);
          this.#known.set(callId, item);
          if (this.#known.size > KNOWN_CALLS) this.#known.delete(this.#known.keys().next().value!);
          out.push(item);
        }
        if (text !== "") {
          out.unshift({ id, kind: "agent", role: "assistant", author: "agent", text, createdAt });
        } else if (m.stopReason === "error" && calls.length === 0) {
          const why = typeof m.errorMessage === "string" ? m.errorMessage : String(m.stopReason);
          out.push({ id, kind: "system", role: "assistant", author: "system", text: `Error: ${why}`, createdAt });
        }
        return out;
      }
      case "pi.tool-result": {
        if (m === undefined) return [];
        const callId = String(m.toolCallId);
        const result = textOf(m.content);
        const isError = m.isError === true;
        const known = this.#known.get(callId) ?? this.#fallback?.(callId);
        if (known !== undefined) {
          const updated: UiEntry = { ...known, tool: { ...known.tool!, result, isError } };
          return [updated];
        }
        // Its call is outside what this mapper saw (a window or resume boundary).
        return [
          {
            id,
            kind: "tool",
            role: "tool",
            author: "agent",
            text: "",
            createdAt: timeOf(m),
            tool: { name: String(m.toolName ?? ""), args: {}, result, isError },
          },
        ];
      }
      case "pi.reset": {
        const handoff = m === undefined ? "" : textOf(m.content);
        const text = handoff === "" ? "Context reset" : `Context reset: ${handoff}`;
        return [{ id, kind: "system", role: "system", author: "system", text, createdAt: timeOf(m) }];
      }
      case "app.stopped": {
        // Entries carry no clock; the core records the time of the stop in `data.at`.
        const at = (entry.data as { at?: unknown } | undefined)?.at;
        const createdAt = typeof at === "number" ? at : Date.now();
        return [{ id, kind: "system", role: "system", author: "system", text: "Đã dừng", createdAt }];
      }
      case "pi.compaction":
        return [{ id, kind: "system", role: "system", author: "system", text: "Conversation compacted", createdAt: timeOf(m) }];
      default:
        // pi.system (prompt and tool changes) and app bookkeeping entries are not shown.
        return [];
    }
  }
}

/** Collapse entries into the UI list: tool results fold into their call's item. */
export function toUiEntries(entries: readonly EntryRecord[], mapper = new EntryMapper()): UiEntry[] {
  const items = new Map<string, UiEntry>();
  for (const e of entries) for (const item of mapper.add(e)) items.set(item.id, item);
  return [...items.values()];
}

/** The `live` event payload from the `pi.live` document. */
export function toUiLive(live: LiveState | undefined, argsOf: (callId: string) => unknown): UiLive {
  const out: UiLive = { busy: live?.run !== undefined, tools: [] };
  const partial = textOf(live?.generation?.message?.content);
  if (partial !== "") out.partial = partial;
  for (const slot of live?.tools ?? []) {
    const tool: UiLive["tools"][number] = {
      callId: slot.callId,
      name: slot.name,
      args: argsOf(slot.callId) ?? {},
      status: slot.status,
    };
    if (slot.output !== undefined) tool.output = slot.output;
    out.tools.push(tool);
  }
  return out;
}
