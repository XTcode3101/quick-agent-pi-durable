import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
  ConversationId,
  ConversationWatch,
  EntryId,
  EntryRecord,
  Harness,
  LiveState,
} from "@earendil-works/pi-durable";
import { EntryMapper, toUiEntries, toUiLive } from "./ui-entries.ts";

const ctx = BACKGROUND_CONTEXT;

/**
 * `reset`: the client's list has a gap it cannot fill (more missed than a resume replays, or the shared window skipped
 * entries); clear the list, a full `snapshot` follows at once.
 */
export type LiveEvent = "snapshot" | "entry" | "live" | "reset" | "aborted";
/** `eventId` is the durable entry ID the event brings the client up to (the SSE `id:`), when there is one. */
export type LiveSend = (event: LiveEvent, data: unknown, eventId?: string) => void;

export class UnknownConversationError extends Error {
  constructor(id: string) {
    super(`Unknown conversation: ${id}`);
    this.name = "UnknownConversationError";
  }
}

/** Most entries a resume replays from storage; a longer gap gets `reset` and the current window instead. */
const RESUME_LIMIT = 100;

class WatchEndedError extends Error {
  constructor() {
    super("conversation watch ended");
  }
}

export interface LiveHubOptions {
  /** Default 100. */
  resumeLimit?: number;
}

type Subscriber = { send: LiveSend; lastId: number };
type Room = {
  watch: ConversationWatch;
  subs: Set<Subscriber>;
  /** Subscribers between getting the room and registering (resume fetch): they keep the watch open too. */
  pending: number;
  entries: readonly EntryRecord[];
  mapper: EntryMapper;
  /** Highest entry ID fanned out so far. */
  newest: number;
  live: string;
  liveValue: unknown;
  ended: boolean;
};

export function parseConversationId(id: string): ConversationId | undefined {
  return /^\d{1,15}$/.test(id) ? (Number(id) as ConversationId) : undefined;
}

const maxId = (entries: readonly EntryRecord[], floor = 0) =>
  entries.reduce((m, e) => Math.max(m, Number(e.id)), floor);

/**
 * Keeps ONE `conversation.watch()` per conversation that has subscribers, and fans each value out to all of them as
 * UI events: a `snapshot` on subscribe, then `entry` for each new entry and `live` when the `pi.live` document's
 * presentation changes. The watch stops when the last subscriber leaves.
 */
export class LiveHub {
  readonly #harness: Harness;
  #rooms = new Map<string, Promise<Room>>();
  #closed = false;
  readonly #resumeLimit: number;

  constructor(harness: Harness, opts: LiveHubOptions = {}) {
    this.#harness = harness;
    this.#resumeLimit = opts.resumeLimit ?? RESUME_LIMIT;
  }

  /**
   * Subscribe to a conversation. Without `fromEntryId` the snapshot holds the current window; with it, only the
   * entries after that one (from storage when they are no longer in the window). Rejects with
   * `UnknownConversationError` for a conversation that does not exist. Resolves with the unsubscribe function.
   */
  async subscribe(conversationId: string, fromEntryId: string | undefined, send: LiveSend): Promise<() => void> {
    if (this.#closed) throw new Error("LiveHub is closed");
    const id = parseConversationId(conversationId);
    if (id === undefined) throw new UnknownConversationError(conversationId);
    const key = String(id);
    // A room can end between being looked up and joined (its last subscriber left, its watch stopped): retry once,
    // which opens a fresh watch.
    for (let attempt = 0; ; attempt++) {
      const room = await this.#room(key, id);
      if (room.ended) {
        this.#drop(key, room);
        if (attempt === 0 && !this.#closed) continue;
        throw new WatchEndedError();
      }
      room.pending++;
      try {
        return await this.#join(key, room, fromEntryId, send);
      } catch (err) {
        if (!(err instanceof WatchEndedError) || attempt > 0 || this.#closed) throw err;
        this.#drop(key, room);
      } finally {
        room.pending--;
        this.#release(key, room);
      }
    }
  }

  /** Forget `room` if it is still the one registered under `key`. */
  #drop(key: string, room: Room): void {
    void this.#rooms.get(key)?.then(
      (r) => {
        if (r === room) this.#rooms.delete(key);
      },
      () => undefined,
    );
  }

  async #join(key: string, room: Room, fromEntryId: string | undefined, send: LiveSend): Promise<() => void> {
    const id = Number(key) as ConversationId;
    const from = fromEntryId !== undefined && /^\d{1,15}$/.test(fromEntryId) ? Number(fromEntryId) : undefined;

    let missed: readonly EntryRecord[] | undefined;
    let gap = false;
    if (from !== undefined) {
      const conversation = await this.#harness.conversation(id, ctx);
      const page = await conversation!.entries(
        { minEntryId: (from + 1) as EntryId, order: "ascending" },
        this.#resumeLimit,
        undefined,
        ctx,
      );
      if (page.next === undefined) missed = page.items;
      else gap = true;
    }

    // From here on synchronous: nothing fans out between composing the snapshot and registering the subscriber.
    if (room.ended || this.#closed) throw new WatchEndedError();
    // Results of calls the client already has must upsert those calls' items: the snapshot's mapper learns the calls
    // up to the resume point from the window, and asks the room's mapper for older ones.
    const mapper = new EntryMapper((callId) => room.mapper.knownCall(callId));
    let source: readonly EntryRecord[];
    if (missed !== undefined) {
      mapper.seed(room.entries.filter((e) => Number(e.id) <= from!));
      const byId = new Map<number, EntryRecord>();
      for (const e of missed) byId.set(Number(e.id), e);
      for (const e of room.entries) if (Number(e.id) > from!) byId.set(Number(e.id), e);
      source = [...byId.values()].sort((a, b) => Number(a.id) - Number(b.id));
    } else {
      source = room.entries;
    }
    const sub: Subscriber = { send, lastId: Math.max(room.newest, maxId(source)) };
    if (gap) safeSend(sub, "reset", {});
    const snapshot = { entries: toUiEntries(source, mapper), live: room.liveValue };
    safeSend(sub, "snapshot", snapshot, sub.lastId > 0 ? String(sub.lastId) : undefined);
    room.subs.add(sub);

    let done = false;
    return () => {
      if (done) return;
      done = true;
      room.subs.delete(sub);
      this.#release(key, room);
    };
  }

  /** Send `event` to everyone now subscribed to the conversation (no event ID: it is not a durable entry). */
  broadcast(conversationId: string, event: "aborted", data: object): void {
    const id = parseConversationId(conversationId);
    if (id === undefined) return;
    void this.#rooms.get(String(id))?.then(
      (room) => {
        for (const sub of room.subs) safeSend(sub, event, data);
      },
      () => undefined,
    );
  }

  async close(): Promise<void> {
    this.#closed = true;
    const rooms = [...this.#rooms.values()];
    this.#rooms.clear();
    await Promise.all(
      rooms.map(async (p) => {
        const room = await p.catch(() => undefined);
        if (room === undefined) return;
        room.subs.clear();
        room.ended = true;
        await room.watch.stop().catch(() => undefined);
      }),
    );
  }

  #room(key: string, id: ConversationId): Promise<Room> {
    let p = this.#rooms.get(key);
    if (p === undefined) {
      p = this.#open(id);
      this.#rooms.set(key, p);
      p.catch(() => {
        if (this.#rooms.get(key) === p) this.#rooms.delete(key);
      });
    }
    return p;
  }

  async #open(id: ConversationId): Promise<Room> {
    const conversation = await this.#harness.conversation(id, ctx);
    if (conversation === undefined) throw new UnknownConversationError(String(id));
    const watch = await conversation.watch(ctx);
    const mapper = new EntryMapper();
    for (const e of watch.value.entries) mapper.add(e);
    const liveValue = toUiLive(watch.value.docs["pi.live"] as LiveState | undefined, (c) => mapper.argsOf(c));
    const room: Room = {
      watch,
      subs: new Set(),
      pending: 0,
      entries: watch.value.entries,
      mapper,
      newest: maxId(watch.value.entries, watch.value.before === undefined ? 0 : Number(watch.value.before)),
      live: JSON.stringify(liveValue),
      liveValue,
      ended: false,
    };
    watch.start(async (call) => {
      if (call.kind !== "value") return;
      const { entries, before, docs } = call.value;
      this.#advance(room, entries, before === undefined ? undefined : Number(before), docs["pi.live"] as LiveState | undefined);
    });
    void watch.closed.then(() => {
      room.ended = true;
      const key = String(id);
      // An ended watch (Harness closed) is dropped, so a later subscriber opens a fresh one.
      void this.#rooms.get(key)?.then((r) => {
        if (r === room) this.#rooms.delete(key);
      });
    });
    return room;
  }

  #advance(room: Room, entries: readonly EntryRecord[], before: number | undefined, live: LiveState | undefined): void {
    room.entries = entries;
    if (before !== undefined && before > room.newest) {
      // The window spliced past entries never fanned out (commits folded into one value): resynchronize everyone.
      room.mapper.seed(entries.filter((e) => Number(e.id) > room.newest));
      room.newest = maxId(entries, before);
      room.liveValue = toUiLive(live, (c) => room.mapper.argsOf(c));
      room.live = JSON.stringify(room.liveValue);
      const snapshot = {
        entries: toUiEntries(entries, new EntryMapper((c) => room.mapper.knownCall(c))),
        live: room.liveValue,
      };
      for (const sub of room.subs) {
        sub.lastId = room.newest;
        safeSend(sub, "reset", {});
        safeSend(sub, "snapshot", snapshot, String(room.newest));
      }
      return;
    }
    for (const entry of entries) {
      const n = Number(entry.id);
      if (n <= room.newest) continue;
      room.newest = n;
      const items = room.mapper.add(entry);
      for (const sub of room.subs) {
        if (n <= sub.lastId) continue;
        sub.lastId = n;
        for (const item of items) safeSend(sub, "entry", item, String(n));
      }
    }
    const liveValue = toUiLive(live, (c) => room.mapper.argsOf(c));
    const json = JSON.stringify(liveValue);
    if (json !== room.live) {
      room.live = json;
      room.liveValue = liveValue;
      for (const sub of room.subs) safeSend(sub, "live", liveValue);
    }
  }

  /** Stop the room's watch once nobody is subscribed. */
  #release(key: string, room: Room): void {
    if (room.subs.size + room.pending > 0) return;
    void this.#rooms.get(key)?.then(
      (r) => {
        if (r !== room || room.subs.size + room.pending > 0) return;
        this.#rooms.delete(key);
        room.ended = true;
        void room.watch.stop().catch(() => undefined);
      },
      () => undefined,
    );
  }
}

function safeSend(sub: Subscriber, event: LiveEvent, data: unknown, eventId?: string): void {
  try {
    sub.send(event, data, eventId);
  } catch (err) {
    console.error("[live-hub] subscriber failed:", err);
  }
}
