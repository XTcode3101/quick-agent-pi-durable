/**
 * chat-core.js — dependency-free chat client for pi-durable-agent sessions.
 *
 * Shared by the full-screen /chat UI and the embeddable widget (which may
 * dynamic-import this file cross-origin), so every URL is built from the
 * explicit `baseUrl`; nothing assumes the page origin. No DOM access: only
 * `fetch`, `EventSource`, `setTimeout` and `URL`, looked up at call time.
 *
 * Server contract (HTTP API, task 9):
 *   POST {base}/api/sessions/:slug/join                 -> { slug, conversationId }  (404 when missing: joining never creates)
 *   POST {base}/api/sessions/:slug/messages {content, name?} -> 202 { submissionId }  (a user's name comes from its token)
 *   GET  {base}/api/sessions/:slug/messages/:id         -> { status: queued|placed|done|unanswered, reason?, placed }
 *   POST {base}/api/sessions/:slug/abort                -> { ok: true }
 *   GET  {base}/api/sessions/:slug/events?token=&name=? -> SSE: snapshot | entry | live | presence | reset | aborted | deleted
 *
 * Entry shape (src/http/ui-entries.ts `UiEntry`): kind "user"|"agent"|"system"|"tool", `author` already set and
 * the "[name]: " prefix already stripped by the server, `createdAt` epoch ms. A tool item is sent first with
 * `tool.result: null`, then again with the SAME id `<entryId>:<callId>` carrying the result: clients upsert by id.
 */

const MAX_BACKOFF_MS = 30_000;
const NAME_PREFIX = /^\[([^\]\n]{1,40})\]:[ \t]?([\s\S]*)$/;
const SYSTEM_KINDS = new Set(["system", "waiting", "reminder", "notice"]);
const SERVER_KINDS = new Set(["user", "agent", "system", "tool"]);

/** @param {unknown} v epoch ms (server contract); ISO strings tolerated; anything else -> 0 (unknown time). */
function toTime(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v) {
    const t = Date.parse(v);
    return Number.isNaN(t) ? 0 : t;
  }
  return 0;
}

/**
 * Base durable entry id: a tool item id `<entryId>:<callId>` resumes from `<entryId>`.
 * @param {unknown} id
 */
export function baseEntryId(id) {
  const s = String(id ?? "");
  const i = s.indexOf(":");
  return i < 0 ? s : s.slice(0, i);
}

/** True if base id `a` is later than `b` (numeric ids compared as numbers; otherwise the newest wins). */
function isLater(a, b) {
  if (!b) return true;
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) return a.length !== b.length ? a.length > b.length : a > b;
  return a !== b;
}

/**
 * Convert one server entry `{ id, kind, role, author, text, createdAt, tool? }`
 * into a UI message `{ id, author, kind, text, createdAt, tool? }`.
 * @param {any} entry
 * @returns {import("./chat-core").ChatMessage}
 */
export function toMessage(entry) {
  const id = String(entry?.id ?? "");
  const createdAt = toTime(entry?.createdAt);
  let text = typeof entry?.text === "string" ? entry.text : entry?.text == null ? "" : String(entry.text);
  const role = entry?.role;
  const rawKind = entry?.kind;

  if (rawKind === "tool" || (!SERVER_KINDS.has(rawKind) && entry?.tool)) {
    const t = entry.tool ?? {};
    return {
      id,
      author: "agent",
      kind: "tool",
      text,
      createdAt,
      tool: { name: String(t.name ?? "tool"), args: t.args, result: t.result, isError: Boolean(t.isError) },
    };
  }

  // Server contract: trust `kind` + `author`; never re-parse user-controlled text.
  if (rawKind === "system") return { id, author: "system", kind: "system", text, createdAt };
  if (rawKind === "agent") return { id, author: "agent", kind: "agent", text, createdAt };
  if (rawKind === "user") {
    const author = typeof entry?.author === "string" && entry.author ? entry.author : "user";
    return { id, author, kind: "user", text, createdAt };
  }

  // Legacy/unknown shape without a server kind: fall back to heuristics.
  if (/^\[Reminder\]/.test(text) || SYSTEM_KINDS.has(rawKind) || role === "system" || entry?.author === "system") {
    return { id, author: "system", kind: "system", text, createdAt };
  }

  if (role === "assistant" || entry?.author === "agent") {
    return { id, author: "agent", kind: "agent", text, createdAt };
  }

  let author = typeof entry?.author === "string" && entry.author ? entry.author : "";
  const m = NAME_PREFIX.exec(text);
  if (m) {
    author = m[1];
    text = m[2];
  }
  return { id, author: author || "user", kind: "user", text, createdAt };
}

/**
 * True when a message status says the server withdrew the message before it reached the transcript (a stop):
 * unanswered and without an entry. Anything else (queued, placed, done, or unknown) is left alone.
 * @param {{ status?: string; placed?: boolean } | undefined} st
 */
export function isWithdrawn(st) {
  return st?.status === "unanswered" && st.placed === false;
}

/**
 * The person's own messages from send until their transcript entry arrives. Shared by /chat and the widget, which only
 * draw the items. Queued messages are withdrawn by a stop, which the stream announces once and not after a reconnect, so
 * the server is asked about every accepted item on `aborted` and once a (re)connected stream has given its snapshot.
 * @param {import("./chat-core").ChatClient} client
 * @param {import("./chat-core").OutboxOptions} opts
 * @returns {import("./chat-core").Outbox}
 */
export function createOutbox(client, { name, onFailed, onCancelled }) {
  /** @type {import("./chat-core").OutboxItem[]} */
  let items = [];
  /** Own entries already seen: a `reset` delivers them again, and they must not settle a newer item with the same text. */
  const seen = new Set();
  /** Counts the moments the server was asked, so a send can tell that one passed before its 202 arrived. */
  let round = 0;
  let reconnected = false;

  function checkAll() {
    round++;
    for (const item of [...items]) void check(item);
  }

  async function check(item) {
    if (!item.submissionId || item.state) return;
    if (item.checking) {
      item.again = true; // the running request may have been answered before this trigger
      return;
    }
    item.checking = true;
    do {
      item.again = false;
      const st = await client.messageStatus(item.submissionId).catch(() => undefined); // failed: the next trigger asks again
      if (items.includes(item) && isWithdrawn(st)) {
        item.state = "cancelled";
        onCancelled(item);
      }
    } while (item.again && !item.state && items.includes(item));
    item.checking = false;
  }

  client.on("aborted", checkAll);
  client.on("status", (s) => {
    if (s.status === "open") reconnected = true;
  });
  // The snapshot's entries come before its `live`: whatever was placed meanwhile is settled by then.
  client.on("live", () => {
    if (!reconnected) return;
    reconnected = false;
    checkAll();
  });

  return {
    async send(item) {
      items.push(item);
      const before = round;
      try {
        item.submissionId = (await client.send(item.text)).submissionId;
      } catch (err) {
        if (!items.includes(item)) return;
        // Without an HTTP status the message may have arrived all the same.
        item.state = /** @type {any} */ (err)?.status ? "refused" : "lost";
        onFailed(item, err);
        return;
      }
      if (round !== before) void check(item);
    },
    settle(msg) {
      if (msg.kind !== "user" || msg.author !== name) return undefined;
      if (msg.id && seen.has(msg.id)) return undefined;
      seen.add(msg.id);
      const same = items.filter((i) => i.text.trim() === msg.text.trim());
      const item = same.find((i) => !i.state) ?? same.find((i) => i.state === "lost");
      if (item) this.drop(item);
      return item;
    },
    drop(item) {
      items = items.filter((i) => i !== item);
    },
    close() {
      items = [];
    },
  };
}

/** @param {string} baseUrl */
function normalizeBase(baseUrl) {
  if (typeof baseUrl !== "string" || !baseUrl) throw new TypeError("createChatClient: baseUrl is required");
  return baseUrl.replace(/\/+$/, "");
}

/**
 * `name` is sent only when given: the server names a user itself, only the admin may pick one.
 * @param {{ baseUrl: string; session: string; name?: string; token?: string }} opts
 * @returns {import("./chat-core").ChatClient}
 */
export function createChatClient(opts) {
  const base = normalizeBase(opts.baseUrl);
  const session = String(opts.session ?? "");
  const name = String(opts.name ?? "");
  const token = opts.token || undefined;
  const slugPath = `${base}/api/sessions/${encodeURIComponent(session)}`;

  /** @type {Map<string, Set<Function>>} */
  const listeners = new Map();
  /** id -> serialized payload: exact repeats are dropped, changed repeats become updates */
  const seen = new Map();
  /** @type {EventSource | null} */
  let source = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let retryTimer = null;
  let attempt = 0;
  let lastEventId = "";
  let closed = false;
  let status = "idle";

  function emit(event, payload) {
    const set = listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(payload);
      } catch (err) {
        if (event !== "error") emit("error", err);
      }
    }
  }

  function setStatus(next, extra) {
    if (status === next && !extra) return;
    status = next;
    emit("status", { status: next, ...extra });
  }

  function headers(json) {
    /** @type {Record<string, string>} */
    const h = { Accept: "application/json" };
    if (json) h["Content-Type"] = "application/json";
    if (token) h.Authorization = `Bearer ${token}`;
    return h;
  }

  async function request(url, body, method = "POST") {
    const res = await fetch(url, { method, headers: headers(method !== "GET"), ...(method === "GET" ? {} : { body: JSON.stringify(body) }) });
    if (!res.ok) {
      let detail = "";
      try {
        const data = await res.json();
        detail = data && typeof data.error === "string" ? data.error : "";
      } catch {
        /* not JSON */
      }
      const err = new Error(detail || `HTTP ${res.status}`);
      // @ts-ignore attach status for callers (401 -> ask for token)
      err.status = res.status;
      throw err;
    }
    try {
      return await res.json();
    } catch {
      return undefined;
    }
  }

  function deliver(entry) {
    const msg = toMessage(entry);
    if (!msg.id) return emit("message", msg);
    const key = JSON.stringify([msg.kind, msg.author, msg.text, msg.createdAt, msg.tool ?? null]);
    const prev = seen.get(msg.id);
    if (prev === key) return; // exact repeat (reconnect replay)
    seen.set(msg.id, key);
    advance(msg.id);
    emit("message", prev === undefined ? msg : { ...msg, replace: true });
  }

  /** Move the resume point forward to the base entry id of `id` (never backwards). */
  function advance(id) {
    const base = baseEntryId(id);
    if (base && isLater(base, lastEventId)) lastEventId = base;
  }

  function parse(ev) {
    try {
      return JSON.parse(ev.data);
    } catch (err) {
      emit("error", err);
      return undefined;
    }
  }

  function eventsUrl() {
    const url = new URL(`${slugPath}/events`);
    if (name) url.searchParams.set("name", name);
    if (token) url.searchParams.set("token", token);
    // EventSource only sends Last-Event-ID on its own internal retries; our
    // manual reconnects pass it as a query param too. Dedupe covers servers that ignore it.
    if (lastEventId) url.searchParams.set("lastEventId", lastEventId);
    return url.toString();
  }

  function connect() {
    if (closed) return;
    const ES = globalThis.EventSource;
    if (typeof ES !== "function") {
      emit("error", new Error("EventSource is not available"));
      return;
    }
    setStatus(attempt === 0 ? "connecting" : "reconnecting");
    const es = new ES(eventsUrl());
    source = es;
    const alive = () => source === es && !closed;
    let opened = false;
    const markOpen = () => {
      if (!alive()) return;
      opened = true;
      attempt = 0;
      setStatus("open");
    };

    es.onopen = markOpen;
    es.addEventListener("snapshot", (ev) => {
      if (!alive()) return;
      markOpen();
      const data = parse(ev);
      if (!data) return;
      for (const e of Array.isArray(data.entries) ? data.entries : []) deliver(e);
      advance(ev.lastEventId);
      if (data.live) emit("live", data.live);
      if (data.presence) emit("presence", data.presence);
    });
    es.addEventListener("entry", (ev) => {
      if (!alive()) return;
      const data = parse(ev);
      if (data) deliver(data);
      advance(ev.lastEventId);
    });
    // The list has a gap the server cannot fill: forget everything, a full snapshot follows at once.
    es.addEventListener("reset", () => {
      if (!alive()) return;
      seen.clear();
      lastEventId = "";
      emit("reset", {});
    });
    es.addEventListener("live", (ev) => {
      if (!alive()) return;
      const data = parse(ev);
      if (data) emit("live", data);
    });
    es.addEventListener("aborted", () => {
      if (!alive()) return;
      emit("aborted", {});
    });
    // The session was deleted: stop for good, no reconnect.
    es.addEventListener("deleted", () => {
      if (!alive()) return;
      stopForGood();
      emit("deleted", {});
    });
    es.addEventListener("presence", (ev) => {
      if (!alive()) return;
      const data = parse(ev);
      if (data) emit("presence", data);
    });
    es.onerror = () => {
      if (!alive()) return;
      // Take over reconnection ourselves so the backoff is predictable.
      es.close();
      source = null;
      scheduleReconnect();
      // EventSource hides the HTTP status. If this stream never opened, probe auth: on 401 stop for good.
      if (!opened) probeAuth();
    };
  }

  function stopForGood() {
    closed = true;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    if (source) source.close();
    source = null;
    setStatus("closed");
  }

  /** Joining never creates, so this cannot bring back a deleted session. */
  async function probeAuth() {
    try {
      await request(`${slugPath}/join`, {});
    } catch (err) {
      const code = /** @type {any} */ (err)?.status;
      if (closed) return;
      // 404: the session is gone. 403: a chat id that no longer has it.
      if (code === 404 || code === 403) {
        stopForGood();
        emit("deleted", {});
      } else if (code === 401) {
        stopForGood();
        emit("error", err);
      }
    }
  }

  function scheduleReconnect() {
    if (closed || retryTimer) return;
    const delay = Math.min(1000 * 2 ** attempt, MAX_BACKOFF_MS);
    attempt += 1;
    setStatus("reconnecting", { retryInMs: delay });
    emit("error", Object.assign(new Error("connection lost"), { retryInMs: delay }));
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connect();
    }, delay);
  }

  return {
    get status() {
      return status;
    },
    async join() {
      if (closed) throw new Error("client is closed");
      await request(`${slugPath}/join`, {});
      if (!source && !retryTimer) connect();
    },
    async send(text) {
      const content = String(text ?? "");
      if (!content.trim()) return { submissionId: "" };
      const res = await request(`${slugPath}/messages`, name ? { name, content } : { content });
      return { submissionId: String(res?.submissionId ?? "") };
    },
    async messageStatus(submissionId) {
      return request(`${slugPath}/messages/${encodeURIComponent(String(submissionId))}`, undefined, "GET");
    },
    async abort() {
      if (closed) throw new Error("client is closed");
      await request(`${slugPath}/abort`, {});
    },
    on(event, fn) {
      let set = listeners.get(event);
      if (!set) listeners.set(event, (set = new Set()));
      set.add(fn);
      return () => {
        set.delete(fn);
      };
    },
    close() {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      if (source) source.close();
      source = null;
      setStatus("closed");
      listeners.clear();
    },
  };
}
