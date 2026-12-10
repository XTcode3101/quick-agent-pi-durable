// Full-screen multiplayer chat UI for pi agent sessions. Vanilla JS, no build step.
// Markdown: window.marked + window.DOMPurify + window.hljs (vendor scripts, loaded with `defer` before this module).
import { createChatClient, createOutbox } from "/assets/chat-core.js";

/** User tokens look like this; anything else (such as a pasted dashboard token) is never sent or stored. */
const TOKEN_RE = /^ut_[A-Za-z0-9_-]+$/;
/** Same rule as the server: shown as `[<name>]: `, so no brackets or line breaks. */
const NAME_RE = /^[^\[\]\r\n]{1,40}$/;
const BAD_TOKEN = "Token không đúng hoặc đã bị thu hồi.";
const BAD_ADMIN = "Phiên đăng nhập dashboard đã hết. Hãy đăng nhập lại dashboard.";
const LOST_ROOM = "Phòng này đã bị xóa hoặc bạn không còn trong phòng.";
const BAD_NAME = "Tên dài 1-40 ký tự, không chứa [ ] hay xuống dòng.";
const REFRESH_MS = 30_000;
const GROUP_WINDOW_MS = 2 * 60 * 1000;
const KEY = {
  userToken: "pichat:user-token",
  /** Written by the dashboard; only read here, and never copied elsewhere. */
  dashboardToken: "pichat:dashboard-token",
  theme: "pichat:theme",
};
/** Keys of the old chat-id flow, removed on boot. */
const OLD_KEYS = ["pichat:chat-id", "pichat:name"];

const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
const el = {
  loginScreen: $("login-screen"),
  loginForm: /** @type {HTMLFormElement} */ ($("login-form")),
  loginToken: /** @type {HTMLInputElement} */ ($("login-token")),
  loginError: $("login-error"),
  loginSubmit: /** @type {HTMLButtonElement} */ ($("login-submit")),
  nameScreen: $("name-screen"),
  nameForm: /** @type {HTMLFormElement} */ ($("name-form")),
  nameInput: /** @type {HTMLInputElement} */ ($("name-input")),
  nameError: $("name-error"),
  nameCancel: /** @type {HTMLButtonElement} */ ($("name-cancel")),
  nameSubmit: /** @type {HTMLButtonElement} */ ($("name-submit")),
  chatScreen: $("chat-screen"),
  sidebar: $("sidebar"),
  sidebarClose: $("sidebar-close"),
  backdrop: $("backdrop"),
  menu: $("menu"),
  newRoom: /** @type {HTMLButtonElement} */ ($("new-room")),
  roomsLabel: $("rooms-label"),
  sessionList: $("session-list"),
  noRooms: $("no-rooms"),
  me: /** @type {HTMLButtonElement} */ ($("me")),
  logout: $("logout"),
  idRow: $("id-row"),
  myId: $("my-id"),
  copyId: $("copy-id"),
  room: $("room"),
  roomName: $("room-name"),
  roomStatus: $("room-status"),
  presence: $("presence"),
  membersBtn: $("members-btn"),
  themeToggle: $("theme-toggle"),
  lobby: $("lobby"),
  lobbyTitle: $("lobby-title"),
  lobbyText: $("lobby-text"),
  lobbyNew: $("lobby-new"),
  thread: $("thread"),
  composerWrap: $("composer-wrap"),
  scroller: $("scroller"),
  empty: $("empty"),
  messages: $("messages"),
  live: $("live"),
  jump: $("jump"),
  typing: $("typing"),
  typingText: $("typing-text"),
  composer: /** @type {HTMLFormElement} */ ($("composer")),
  input: /** @type {HTMLTextAreaElement} */ ($("input")),
  send: /** @type {HTMLButtonElement} */ ($("send")),
  stop: /** @type {HTMLButtonElement} */ ($("stop")),
  membersDialog: /** @type {HTMLDialogElement} */ ($("members-dialog")),
  membersClose: $("members-close"),
  memberList: $("member-list"),
  addMember: /** @type {HTMLFormElement} */ ($("add-member")),
  addMemberId: /** @type {HTMLInputElement} */ ($("add-member-id")),
  membersError: $("members-error"),
  deleteRoom: /** @type {HTMLButtonElement} */ ($("delete-room")),
  leaveRoom: /** @type {HTMLButtonElement} */ ($("leave-room")),
  toast: $("toast"),
};

const pendingBox = document.createElement("div");
pendingBox.className = "messages pending-box";
el.live.after(pendingBox);

/* ------------------------------------------------------------------ */
/* Storage helpers                                                     */
/* ------------------------------------------------------------------ */

const store = {
  get(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      if (value == null || value === "") localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch {
      /* private mode */
    }
  },
};

/* ------------------------------------------------------------------ */
/* Small utilities                                                     */
/* ------------------------------------------------------------------ */

function h(tag, attrs, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? "" : String(v));
    }
  }
  for (const c of children) if (c != null) node.append(c);
  return node;
}

function icon(name, cls) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  if (cls) svg.setAttribute("class", cls);
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

function hashHue(name) {
  let x = 2166136261;
  for (let i = 0; i < name.length; i++) {
    x ^= name.charCodeAt(i);
    x = Math.imul(x, 16777619);
  }
  return (x >>> 0) % 360;
}

function initials(name) {
  const parts = name.trim().split(/[\s._-]+/).filter(Boolean);
  if (!parts.length) return "?";
  const first = Array.from(parts[0])[0] ?? "?";
  const second = parts.length > 1 ? (Array.from(parts[1])[0] ?? "") : "";
  return (first + second).toUpperCase();
}

function avatar(name, opts = {}) {
  if (opts.agent) {
    return h("div", { class: `avatar agent${opts.small ? " sm" : ""}`, title: "Agent", "aria-hidden": "true" }, icon("spark"));
  }
  const hue = hashHue(name.toLowerCase());
  const node = h("div", { class: `avatar${opts.small ? " sm" : ""}`, title: name, "aria-hidden": "true" });
  node.textContent = initials(name);
  node.style.background = `linear-gradient(135deg, hsl(${hue} 62% 56%), hsl(${(hue + 28) % 360} 58% 46%))`;
  return node;
}

function toDate(value) {
  const d = new Date(typeof value === "number" ? value : String(value ?? ""));
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

const timeFmt = new Intl.DateTimeFormat("vi-VN", { hour: "2-digit", minute: "2-digit" });
const fullFmt = new Intl.DateTimeFormat("vi-VN", { dateStyle: "full", timeStyle: "short" });
const dayFmt = new Intl.DateTimeFormat("vi-VN", { weekday: "long", day: "numeric", month: "long", year: "numeric" });

function timeEl(date) {
  return h("time", { class: "time", datetime: date.toISOString(), title: fullFmt.format(date), text: timeFmt.format(date) });
}

function dayKey(d) {
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function dayLabel(d) {
  const today = new Date();
  const yesterday = new Date(today.getTime() - 86400000);
  if (dayKey(d) === dayKey(today)) return "Hôm nay";
  if (dayKey(d) === dayKey(yesterday)) return "Hôm qua";
  const s = dayFmt.format(d);
  return s.charAt(0).toUpperCase() + s.slice(1);
}

let toastTimer = 0;
function toast(text) {
  el.toast.textContent = text;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (el.toast.hidden = true), 2200);
}

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through */
  }
  // Plain-http LAN addresses are not a secure context: use the legacy path.
  const ta = h("textarea", { readonly: true, style: "position:fixed;top:-1000px;opacity:0" });
  ta.value = text;
  document.body.append(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

function stringify(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/* ------------------------------------------------------------------ */
/* Markdown                                                            */
/* ------------------------------------------------------------------ */

let mdReady = false;
function setupMarkdown() {
  if (mdReady) return;
  mdReady = true;
  const w = /** @type {any} */ (window);
  if (w.marked?.use) w.marked.use({ gfm: true, breaks: true });
  if (w.DOMPurify?.addHook) {
    w.DOMPurify.addHook("afterSanitizeAttributes", (node) => {
      if (node.tagName === "A" && node.getAttribute("href")) {
        node.setAttribute("target", "_blank");
        node.setAttribute("rel", "noopener noreferrer");
      }
    });
  }
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

/** Render markdown safely into `target`. Without DOMPurify we never inject HTML. */
function renderMarkdown(target, text, { highlight = true } = {}) {
  setupMarkdown();
  const w = /** @type {any} */ (window);
  if (w.marked && w.DOMPurify) {
    let html;
    try {
      html = w.marked.parse(text);
    } catch {
      html = `<p>${escapeHtml(text)}</p>`;
    }
    target.innerHTML = w.DOMPurify.sanitize(html, { USE_PROFILES: { html: true }, FORBID_TAGS: ["style"], FORBID_ATTR: ["style"] });
  } else {
    target.textContent = text;
    target.style.whiteSpace = "pre-wrap";
    return;
  }
  for (const code of target.querySelectorAll("pre > code")) enhanceCode(/** @type {HTMLElement} */ (code), highlight);
}

function enhanceCode(code, highlight) {
  const pre = /** @type {HTMLElement} */ (code.parentElement);
  const lang = /language-([\w+#-]+)/.exec(code.className)?.[1] ?? "";
  const hljs = /** @type {any} */ (window).hljs;
  if (highlight && hljs) {
    try {
      if (lang && hljs.getLanguage(lang)) hljs.highlightElement(code);
      else if (!lang && code.textContent && code.textContent.length < 5000) hljs.highlightElement(code);
    } catch {
      /* keep plain */
    }
  }
  const btn = h("button", { class: "copy-btn", type: "button", "aria-label": "Sao chép code" }, icon("copy"), h("span", { text: "Sao chép" }));
  btn.addEventListener("click", async () => {
    const ok = await copyText(code.textContent ?? "");
    const label = btn.querySelector("span");
    btn.classList.toggle("done", ok);
    btn.replaceChild(icon(ok ? "check" : "copy"), btn.querySelector("svg"));
    if (label) label.textContent = ok ? "Đã chép" : "Lỗi";
    setTimeout(() => {
      btn.classList.remove("done");
      btn.replaceChild(icon("copy"), btn.querySelector("svg"));
      if (label) label.textContent = "Sao chép";
    }, 1600);
  });
  const block = h("div", { class: "code-block" }, h("div", { class: "code-head" }, h("span", { class: "code-lang", text: lang || "code" }), btn));
  pre.replaceWith(block);
  block.append(pre);
}

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

const state = {
  /** @type {import("../assets/chat-core").ChatClient | null} */
  client: null,
  /** Own messages of `client` without an entry yet, drawn in `pendingBox`. @type {import("../assets/chat-core").Outbox | null} */
  outbox: null,
  /** Slug of the open room; "" in the lobby. */
  session: "",
  /** My name ("" until set): own messages are recognised by it. */
  name: "",
  /** My user id; null for the admin. @type {string | null} */
  myId: null,
  /** What the requests carry: my user token, or the dashboard token of an admin who opened a room from there. */
  token: "",
  /** Opened from the dashboard with its token: one room, no room management. */
  admin: false,
  /** Rooms I am a member of, as `GET /api/sessions` lists them. @type {any[]} */
  rooms: [],
  /** Slug of a room I am leaving or deleting myself: its `deleted` event is expected. */
  leaving: "",
  /** last rendered group, for 2-minute grouping */
  group: /** @type {null | { key: string; at: number; body: HTMLElement }} */ (null),
  lastDay: "",
  count: 0,
  unread: 0,
  stickToBottom: true,
  live: /** @type {{ busy: boolean; partial?: string; tools: any[] }} */ ({ busy: false, tools: [] }),
  /** text of the most recent final agent message, to ignore a stale partial after it */
  settledText: "",
};

/* ------------------------------------------------------------------ */
/* Scrolling                                                           */
/* ------------------------------------------------------------------ */

function isNearBottom() {
  const s = el.scroller;
  return s.scrollHeight - s.scrollTop - s.clientHeight < 80;
}

function scrollToBottom(smooth = false) {
  el.scroller.scrollTo({ top: el.scroller.scrollHeight, behavior: smooth ? "smooth" : "auto" });
}

/** Run a DOM mutation, keeping the view pinned to the bottom if it was there. */
function mutate(fn, { isNew = false } = {}) {
  const stick = state.stickToBottom || isNearBottom();
  fn();
  updateEmpty();
  if (stick) {
    scrollToBottom();
    el.jump.hidden = true;
  } else if (isNew) {
    el.jump.hidden = false;
  }
}

el.scroller.addEventListener(
  "scroll",
  () => {
    state.stickToBottom = isNearBottom();
    if (state.stickToBottom) el.jump.hidden = true;
  },
  { passive: true },
);

el.jump.addEventListener("click", () => {
  state.stickToBottom = true;
  el.jump.hidden = true;
  scrollToBottom(true);
});

function updateEmpty() {
  el.empty.hidden = state.count > 0 || pendingBox.childElementCount > 0 || el.live.childElementCount > 0;
}

/* ------------------------------------------------------------------ */
/* Message rendering                                                   */
/* ------------------------------------------------------------------ */

function groupKey(msg) {
  return msg.kind === "user" ? `u:${msg.author}` : "agent";
}

function buildGroup(msg, at, { live = false } = {}) {
  const isAgent = msg.kind !== "user";
  const mine = !isAgent && msg.author === state.name;
  const name = isAgent ? "Agent" : msg.author;
  const head = h(
    "div",
    { class: "group-head" },
    h("span", { class: "author", text: name }),
    isAgent ? h("span", { class: "badge", text: "AI" }) : mine ? h("span", { class: "badge you", text: "Bạn" }) : null,
    live || !at ? null : timeEl(at),
  );
  const body = h("div", { class: "group-body" }, head);
  const group = h("div", { class: `group${isAgent ? " agent" : ""}${mine ? " mine" : ""}` }, avatar(name, { agent: isAgent }), body);
  return { group, body };
}

function bubble(msg) {
  if (msg.kind === "tool") {
    const card = toolCard(msg.tool ?? { name: "tool" }, { text: msg.text });
    card.dataset.id = msg.id;
    trackCall(card, msg);
    return card;
  }
  const node = h("div", { class: "msg md", "data-id": msg.id });
  renderMarkdown(node, msg.text);
  return node;
}

function toolPreview(args) {
  if (args == null) return "";
  if (typeof args === "string") return args;
  if (typeof args === "object") {
    for (const k of ["command", "cmd", "path", "file_path", "query", "url", "pattern", "message"]) {
      if (typeof args[k] === "string") return args[k];
    }
  }
  return stringify(args).replace(/\s+/g, " ");
}

/**
 * Call ID -> its card in the transcript. The entry comes when the call starts, without a result: until the result
 * arrives the live state is drawn in that card, so a running call is shown once.
 * @type {Map<string, { card: HTMLElement; running: boolean }>}
 */
const shownCalls = new Map();

function trackCall(card, msg) {
  shownCalls.set(msg.id.slice(msg.id.indexOf(":") + 1), { card, running: msg.tool?.result == null });
}

/**
 * Collapsible tool card. `live` cards show a running status and streamed output.
 * @param {{ name: string; args?: unknown; result?: unknown; isError?: boolean; output?: string; status?: string }} tool
 */
function toolCard(tool, { live = false, text = "" } = {}) {
  const card = h("details", { class: `tool-card${tool.isError ? " error" : ""}` });
  fillToolCard(card, tool, { live, text });
  return card;
}

function fillToolCard(card, tool, { live = false, text = "" } = {}) {
  live ||= tool.result == null && !text; // called, no result yet
  card.classList.toggle("error", Boolean(tool.isError) || tool.status === "error");
  const status = live
    ? h("span", { class: "tool-status" }, h("span", { class: "spinner" }), h("span", { text: liveToolStatus(tool.status) }))
    : tool.isError
      ? h("span", { class: "tool-status err", text: "Lỗi" })
      : h("span", { class: "tool-status ok" }, icon("check"));
  const summary = h(
    "summary",
    null,
    h("span", { "aria-hidden": "true", text: "🔧" }),
    h("span", { class: "tool-name", text: tool.name }),
    h("span", { class: "tool-preview", text: toolPreview(tool.args) }),
    status,
    icon("chev", "tool-chev"),
  );
  const body = h("div", { class: "tool-body" });
  if (tool.args !== undefined) body.append(h("div", { class: "tool-label", text: "Tham số" }), h("pre", { text: stringify(tool.args) }));
  if (live) {
    if (tool.output) body.append(h("div", { class: "tool-label", text: "Output" }), h("pre", { class: "tool-live-out", text: tool.output }));
  } else {
    const result = tool.result !== undefined ? stringify(tool.result) : text;
    body.append(h("div", { class: "tool-label", text: tool.isError ? "Lỗi" : "Kết quả" }), h("pre", { class: "tool-result", text: result || "(trống)" }));
  }
  card.replaceChildren(summary, body);
  if (live) {
    const out = body.querySelector(".tool-live-out");
    if (out) out.scrollTop = out.scrollHeight;
  }
}

function liveToolStatus(status) {
  switch (status) {
    case "sleeping":
      return "đang chờ";
    case "waiting":
      return "đang chờ";
    case "queued":
    case "pending":
      return "đang xếp hàng";
    default:
      return "đang chạy";
  }
}

function systemRow(msg, at) {
  let text = msg.text;
  let prefix = "";
  const m = /^\[Reminder\]\s*/.exec(text);
  if (m) {
    prefix = "⏰ Nhắc việc:";
    text = text.slice(m[0].length);
  }
  const content = h("span", { class: "md" });
  renderMarkdown(content, text);
  return h(
    "div",
    { class: "system", "data-id": msg.id },
    h("div", { class: "system-pill" }, prefix ? h("strong", { text: prefix }) : null, content, at ? timeEl(at) : null),
  );
}

/** `createdAt` is epoch ms; 0 (or invalid) means unknown: no day separator, no timestamp. */
function msgDate(createdAt) {
  return typeof createdAt === "number" && createdAt > 0 ? toDate(createdAt) : null;
}

function appendMessage(msg) {
  const at = msgDate(msg.createdAt);
  if (at) {
    const day = dayKey(at);
    if (day !== state.lastDay) {
      state.lastDay = day;
      state.group = null;
      el.messages.append(h("div", { class: "day-sep", text: dayLabel(at) }));
    }
  }
  state.count++;

  if (msg.kind === "system") {
    state.group = null;
    el.messages.append(systemRow(msg, at));
    return;
  }

  const key = groupKey(msg);
  const g = state.group;
  const t = at ? at.getTime() : g?.at ?? 0;
  if (g && g.key === key && t - g.at <= GROUP_WINDOW_MS && t >= g.at - 1000) {
    g.body.append(bubble(msg));
    g.at = t;
    return;
  }
  const { group, body } = buildGroup(msg, at);
  body.append(bubble(msg));
  el.messages.append(group);
  state.group = { key, at: t, body };
}

/** Upsert: re-render the node already shown for `msg.id` (e.g. a tool card whose result arrived). */
function updateMessage(msg) {
  const node = [...el.messages.querySelectorAll("[data-id]")].find((n) => /** @type {HTMLElement} */ (n).dataset.id === msg.id);
  if (!node) return false;
  if (msg.kind === "tool" && node.matches("details.tool-card")) {
    fillToolCard(/** @type {HTMLElement} */ (node), msg.tool ?? { name: "tool" }, { text: msg.text });
    trackCall(node, msg);
  } else if (msg.kind === "system" && node.matches(".system")) {
    node.replaceWith(systemRow(msg, msgDate(msg.createdAt)));
  } else if ((msg.kind === "user" || msg.kind === "agent") && node.matches(".msg")) {
    renderMarkdown(/** @type {HTMLElement} */ (node), msg.text);
  } else {
    node.replaceWith(bubble(msg));
  }
  return true;
}

/* Batch synchronous bursts (a snapshot replays many entries) into one paint without entry animations. */
let queue = [];
function onMessage(msg) {
  queue.push(msg);
  if (queue.length === 1) queueMicrotask(flushQueue);
}

function flushQueue() {
  const batch = queue;
  queue = [];
  const burst = batch.length > 3;
  let fresh = 0;
  mutate(
    () => {
      for (const msg of batch) {
        if (msg.replace && updateMessage(msg)) continue;
        const mine = msg.kind === "user" && msg.author === state.name;
        state.outbox?.settle(msg)?.node.remove();
        if (msg.kind === "agent") settleStream(msg.text);
        appendMessage(msg);
        if (!mine) fresh++;
      }
      if (batch.some((msg) => msg.kind === "tool")) {
        renderLiveTools(state.live.busy ? state.live.tools : []); // a live card may have got its transcript card
        teardownLiveIfIdle();
      }
      if (burst) for (const node of el.messages.querySelectorAll(".group, .system")) node.style.animation = "none";
    },
    { isNew: true },
  );
  // A burst is a snapshot replay, not new activity. Own messages never count as unread.
  if (!burst && fresh && document.hidden) {
    state.unread += fresh;
    updateTitle();
  }
}

function updateTitle() {
  const base = state.session ? `${roomTitle(currentRoom(), state.session)} · pi agent` : "Chat · pi agent";
  document.title = state.unread ? `(${state.unread}) ${base}` : base;
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && state.unread) {
    state.unread = 0;
    updateTitle();
  }
});

/* ------------------------------------------------------------------ */
/* Live: streaming partial answer + running tools                      */
/* ------------------------------------------------------------------ */

const stream = {
  target: "",
  shown: 0,
  raf: 0,
  /** @type {{ group: HTMLElement; body: HTMLElement; tools: HTMLElement; text: HTMLElement; caret: HTMLElement } | null} */
  view: null,
  /** callId -> card, so open/closed state survives updates */
  toolCards: new Map(),
};

function ensureLiveView() {
  if (stream.view) return stream.view;
  const { group, body } = buildGroup({ kind: "agent", author: "agent" }, new Date(), { live: true });
  const tools = h("div", { class: "live-tools" });
  const text = h("div", { class: "msg md" });
  const caret = h("span", { class: "stream-caret", "aria-hidden": "true" });
  body.append(tools, text);
  el.live.append(group);
  stream.view = { group, body, tools, text, caret };
  return stream.view;
}

function teardownLiveIfIdle() {
  const hasTools = stream.toolCards.size > 0;
  if (!stream.target && !hasTools && stream.view) {
    stream.view.group.remove();
    stream.view = null;
  }
}

function settleStream(finalText) {
  state.settledText = finalText;
  stream.target = "";
  stream.shown = 0;
  if (stream.raf) cancelAnimationFrame(stream.raf);
  stream.raf = 0;
  if (stream.view) stream.view.text.replaceChildren();
  teardownLiveIfIdle();
  updateTyping();
}

function onLive(live) {
  state.live = { busy: Boolean(live?.busy), partial: typeof live?.partial === "string" ? live.partial : undefined, tools: Array.isArray(live?.tools) ? live.tools : [] };
  el.stop.hidden = !state.live.busy;
  let partial = state.live.partial ?? "";
  if (!state.live.busy) partial = "";
  // A final answer already rendered; its last partial may still be echoed once.
  if (partial && state.settledText && (partial === state.settledText || state.settledText.startsWith(partial))) partial = "";
  else if (partial) state.settledText = "";

  mutate(() => {
    renderLiveTools(state.live.busy ? state.live.tools : []);
    if (!partial) {
      stream.target = "";
      stream.shown = 0;
      if (stream.view) stream.view.text.replaceChildren();
    } else {
      const prefix = stream.target.slice(0, stream.shown);
      if (!partial.startsWith(prefix)) stream.shown = 0;
      stream.target = partial;
      ensureLiveView();
      if (!stream.raf) stream.raf = requestAnimationFrame(tick);
    }
    teardownLiveIfIdle();
  });
  updateTyping();
}

function tick() {
  stream.raf = 0;
  const view = stream.view;
  if (!view || !stream.target) return;
  const backlog = stream.target.length - stream.shown;
  if (backlog > 0) {
    // Reveal faster when far behind so we never lag the server noticeably.
    const step = Math.max(2, Math.ceil(backlog / 10));
    stream.shown = Math.min(stream.target.length, stream.shown + step);
    // Avoid splitting a surrogate pair.
    const code = stream.target.charCodeAt(stream.shown - 1);
    if (code >= 0xd800 && code <= 0xdbff && stream.shown < stream.target.length) stream.shown++;
    mutate(() => {
      renderMarkdown(view.text, stream.target.slice(0, stream.shown), { highlight: false });
      const last = lastTextContainer(view.text);
      last.append(view.caret);
    });
  }
  if (stream.shown < stream.target.length) stream.raf = requestAnimationFrame(tick);
}

function lastTextContainer(root) {
  let node = /** @type {Element} */ (root);
  for (;;) {
    const child = node.lastElementChild;
    if (!child || child.classList.contains("stream-caret")) return node;
    if (["P", "LI", "UL", "OL", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6", "TD", "TR", "TBODY", "TABLE"].includes(child.tagName)) node = child;
    else if (child.classList.contains("code-block")) return child.querySelector("code") ?? child;
    else return node;
  }
}

function renderLiveTools(tools) {
  const ids = new Set();
  for (const t of tools) {
    const id = String(t.callId ?? t.name);
    const shown = shownCalls.get(id);
    if (shown) {
      if (shown.running) fillToolCard(shown.card, t, { live: true });
      continue;
    }
    ids.add(id);
    let card = stream.toolCards.get(id);
    if (!card) {
      const view = ensureLiveView();
      card = toolCard(t, { live: true });
      stream.toolCards.set(id, card);
      view.tools.append(card);
    } else {
      fillToolCard(card, t, { live: true });
    }
  }
  for (const [id, card] of stream.toolCards) {
    if (!ids.has(id)) {
      card.remove();
      stream.toolCards.delete(id);
    }
  }
}

function updateTyping() {
  const { busy, tools } = state.live;
  const streaming = Boolean(stream.target);
  el.typing.hidden = !busy || streaming;
  if (busy && !streaming) {
    const running = tools.find((t) => t.status !== "done");
    el.typingText.textContent = running ? `Agent đang chạy ${running.name}…` : "Agent đang trả lời…";
  }
}

/* ------------------------------------------------------------------ */
/* Pending (optimistic) sends                                          */
/* ------------------------------------------------------------------ */

function addPending(text) {
  const at = new Date();
  const { group, body } = buildGroup({ kind: "user", author: state.name }, at);
  const node = h("div", { class: "msg md pending" });
  renderMarkdown(node, text);
  body.append(node);
  group.style.animation = "msg-in .22s";
  state.stickToBottom = true;
  mutate(() => pendingBox.append(group));
  return { text, node: group };
}

function failPending(outbox, item, label) {
  const msgNode = item.node.querySelector(".msg");
  msgNode?.classList.add("failed");
  const retry = h("button", { type: "button", text: "Gửi lại" });
  const discard = h("button", { type: "button", text: "Bỏ" });
  const row = h("div", { class: "msg-fail" }, h("span", { text: label }), retry, discard);
  item.node.querySelector(".group-body")?.append(row);
  const drop = () => {
    item.node.remove();
    outbox.drop(item);
    updateEmpty();
  };
  retry.addEventListener("click", () => {
    drop();
    sendText(item.text);
  });
  discard.addEventListener("click", drop);
}

function sendText(text) {
  if (!state.outbox || !text.trim()) return;
  void state.outbox.send(addPending(text));
}

/* ------------------------------------------------------------------ */
/* Composer                                                            */
/* ------------------------------------------------------------------ */

function autosize() {
  el.input.style.height = "auto";
  el.input.style.height = `${Math.min(el.input.scrollHeight, 200)}px`;
  el.send.disabled = !el.input.value.trim();
}

el.input.addEventListener("input", autosize);
el.input.addEventListener("keydown", (e) => {
  // isComposing: do not send while an IME (e.g. Vietnamese Telex) is composing.
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    el.composer.requestSubmit();
  }
});
el.composer.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = el.input.value;
  if (!text.trim()) return;
  el.input.value = "";
  autosize();
  sendText(text);
  el.input.focus();
});

/* ------------------------------------------------------------------ */
/* Header: presence, status, theme                                     */
/* ------------------------------------------------------------------ */

function onPresence(p) {
  const online = Array.isArray(p?.online) ? [...p.online] : [];
  online.sort((a, b) => (a === state.name ? -1 : b === state.name ? 1 : a.localeCompare(b)));
  const max = 4;
  const stack = h("div", { class: "presence-stack" });
  for (const name of online.slice(0, max)) stack.append(avatar(name, { small: true }));
  if (online.length > max) {
    const more = h("div", { class: "avatar sm more", text: `+${online.length - max}` });
    stack.append(more);
  }
  const label = online.length ? `${online.length} online` : "";
  el.presence.replaceChildren(stack, h("span", { class: "presence-count", text: label }));
  el.presence.title = online.length ? `Đang online: ${online.join(", ")}` : "";
  el.presence.setAttribute("aria-label", el.presence.title || "Chưa có ai online");
}

function onStatus({ status }) {
  const text = {
    connecting: "Đang kết nối…",
    reconnecting: "Mất kết nối, đang thử lại…",
    open: "Đã kết nối",
    closed: "Đã ngắt",
    idle: "",
  }[status] ?? "";
  el.roomStatus.dataset.state = status;
  const t = el.roomStatus.querySelector(".room-status-text");
  if (t) t.textContent = text;
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const dark = theme === "dark";
  /** @type {HTMLLinkElement} */ ($("hljs-light")).disabled = dark;
  /** @type {HTMLLinkElement} */ ($("hljs-dark")).disabled = !dark;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#0f1115" : "#ffffff");
}

el.themeToggle.addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  store.set(KEY.theme, next);
  applyTheme(next);
});

matchMedia("(prefers-color-scheme: dark)").addEventListener("change", (e) => {
  if (!store.get(KEY.theme)) applyTheme(e.matches ? "dark" : "light");
});

/* ------------------------------------------------------------------ */
/* API                                                                 */
/* ------------------------------------------------------------------ */

/**
 * JSON request with the current token. Rejects with `{ status, serverMessage }` (the server's `error` text) on a non-2xx.
 * @param {string} method
 * @param {string} path
 * @param {unknown} [body]
 */
async function api(method, path, body) {
  /** @type {Record<string, string>} */
  const headers = { Authorization: `Bearer ${state.token}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* empty body */
  }
  if (!res.ok) {
    const serverMessage = typeof data?.error === "string" ? data.error : "";
    throw Object.assign(new Error(serverMessage || `HTTP ${res.status}`), { status: res.status, serverMessage });
  }
  return data;
}

const roomPath = (slug, rest = "") => `/api/sessions/${encodeURIComponent(slug)}${rest}`;

function errorText(err) {
  const e = /** @type {any} */ (err);
  if (e?.serverMessage) return e.serverMessage;
  if (e?.status) return `Server trả lỗi ${e.status}${e.message && !/^HTTP/.test(e.message) ? `: ${e.message}` : ""}.`;
  return "Không kết nối được server. Kiểm tra mạng rồi thử lại.";
}

/**
 * Handle an error that says the access is gone, not that a request failed; false for any other error.
 * 401: the token is no longer valid. 403 and 404 (with `room`): the open room is gone for us.
 */
function lostAccess(err, { room = true } = {}) {
  const status = /** @type {any} */ (err)?.status;
  if (status === 401) signOut(state.admin ? BAD_ADMIN : BAD_TOKEN);
  else if (room && (status === 403 || status === 404)) onSessionLost();
  else return false;
  return true;
}

/* ------------------------------------------------------------------ */
/* Sidebar                                                             */
/* ------------------------------------------------------------------ */

const currentRoom = () => state.rooms.find((r) => r.slug === state.session);
const roomTitle = (room, slug) => room?.title || slug;

function renderSessions() {
  el.sessionList.replaceChildren();
  for (const room of state.rooms) {
    const active = room.slug === state.session;
    const item = h(
      "button",
      { class: `session-item${active ? " active" : ""}`, type: "button", "aria-current": active ? "page" : null, "data-slug": room.slug },
      icon("hash"),
      h("span", { class: "label", text: roomTitle(room, room.slug) }),
      room.isOwner ? h("span", { class: "owner-star", title: "Bạn là chủ phòng", "aria-label": "chủ phòng", text: "★" }) : null,
    );
    item.addEventListener("click", () => {
      closeSidebar();
      if (room.slug !== state.session) enterSession(room.slug);
    });
    el.sessionList.append(item);
  }
  el.noRooms.hidden = state.admin || state.rooms.length > 0;
}

function renderMe() {
  const name = state.name || "Chưa đặt tên";
  el.me.replaceChildren(avatar(name, { small: true }), h("span", { class: "name", text: name }));
  el.me.disabled = state.admin;
  el.myId.textContent = state.myId ?? "";
}

/** The room header: title (the owner may click it to rename), and the members button. */
function renderRoomHeader() {
  const room = currentRoom();
  const owner = Boolean(room?.isOwner) && !state.admin;
  el.roomName.textContent = roomTitle(room, state.session);
  el.roomName.classList.toggle("editable", owner);
  if (owner) {
    el.roomName.setAttribute("role", "button");
    el.roomName.setAttribute("tabindex", "0");
    el.roomName.title = "Bấm để đổi tên phòng";
  } else {
    el.roomName.removeAttribute("role");
    el.roomName.removeAttribute("tabindex");
    el.roomName.removeAttribute("title");
  }
  el.membersBtn.hidden = state.admin || !state.session;
  updateTitle();
}

function openSidebar() {
  el.chatScreen.classList.add("sidebar-open");
  el.backdrop.hidden = false;
}

function closeSidebar() {
  el.chatScreen.classList.remove("sidebar-open");
  el.backdrop.hidden = true;
}

el.menu.addEventListener("click", openSidebar);
el.sidebarClose.addEventListener("click", closeSidebar);
el.backdrop.addEventListener("click", closeSidebar);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeSidebar();
});

el.logout.addEventListener("click", () => signOut());
el.me.addEventListener("click", () => {
  if (!state.admin) showName();
});
el.copyId.addEventListener("click", async () => {
  if (!state.myId) return;
  const ok = await copyText(state.myId);
  toast(ok ? "Đã chép user id" : state.myId);
});

/** Rooms I am in, as the server lists them now. */
async function loadRooms() {
  if (state.admin || !state.token) return;
  const token = state.token;
  try {
    const rooms = await api("GET", "/api/sessions");
    if (state.token !== token) return;
    state.rooms = Array.isArray(rooms) ? rooms : [];
    renderSessions();
    if (state.session) renderRoomHeader();
  } catch (err) {
    if (state.token === token) lostAccess(err, { room: false });
  }
}

async function createRoom() {
  if (state.admin) return;
  el.newRoom.disabled = true;
  try {
    const room = await api("POST", "/api/sessions", {});
    state.rooms = [room, ...state.rooms.filter((r) => r.slug !== room.slug)];
    renderSessions();
    closeSidebar();
    await enterSession(room.slug);
  } catch (err) {
    if (!lostAccess(err, { room: false })) toast(`Không tạo được phòng: ${errorText(err)}`);
  } finally {
    el.newRoom.disabled = false;
  }
}

el.newRoom.addEventListener("click", createRoom);
el.lobbyNew.addEventListener("click", createRoom);

async function renameRoom() {
  const room = currentRoom();
  if (!room?.isOwner || state.admin) return;
  const input = prompt("Tên phòng mới (1-80 ký tự):", roomTitle(room, room.slug));
  const title = input?.trim();
  if (!title || title === room.title) return;
  try {
    const updated = await api("PATCH", roomPath(room.slug), { title });
    room.title = typeof updated?.title === "string" ? updated.title : title;
    renderSessions();
    renderRoomHeader();
  } catch (err) {
    if (!lostAccess(err)) toast(errorText(err));
  }
}

el.roomName.addEventListener("click", renameRoom);
el.roomName.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    renameRoom();
  }
});

/* Rooms I was added to show up on the next reload: when the tab is visible again, and every 30 s. */
let refreshTimer = 0;
function startRefresh() {
  clearInterval(refreshTimer);
  refreshTimer = window.setInterval(() => {
    if (!el.chatScreen.isConnected) return clearInterval(refreshTimer); // the page was replaced
    if (!document.hidden) loadRooms();
  }, REFRESH_MS);
}

document.addEventListener("visibilitychange", () => {
  if (!el.chatScreen.isConnected || document.hidden || el.chatScreen.hidden) return;
  loadRooms();
});

/* ------------------------------------------------------------------ */
/* Members panel                                                       */
/* ------------------------------------------------------------------ */

function openDialog() {
  const d = el.membersDialog;
  if (d.open) return;
  if (typeof d.showModal === "function") d.showModal();
  else d.setAttribute("open", "");
}

function closeMembers() {
  const d = el.membersDialog;
  if (typeof d.close === "function" && d.open) d.close();
  d.removeAttribute("open");
}

function membersError(text) {
  el.membersError.textContent = text;
  el.membersError.hidden = !text;
}

async function openMembers() {
  if (state.admin || !state.session) return;
  el.memberList.replaceChildren(h("li", { class: "member-loading", text: "Đang tải…" }));
  el.addMember.hidden = el.deleteRoom.hidden = el.leaveRoom.hidden = true;
  membersError("");
  openDialog();
  await refreshMembers();
}

async function refreshMembers() {
  const slug = state.session;
  if (!slug) return;
  try {
    const members = await api("GET", roomPath(slug, "/members"));
    if (slug === state.session) renderMembers(Array.isArray(members) ? members : []);
  } catch (err) {
    if (slug === state.session && !lostAccess(err)) membersError(errorText(err));
  }
}

function renderMembers(members) {
  const iOwn = members.some((m) => m.isOwner && m.userId === state.myId);
  el.memberList.replaceChildren(
    ...members.map((m) => {
      const name = m.name || "chưa đặt tên";
      const remove =
        iOwn && m.userId !== state.myId
          ? h("button", { class: "btn btn-ghost btn-sm member-remove", type: "button", text: "Bớt", onclick: () => removeMember(m) })
          : null;
      return h(
        "li",
        { class: "member", "data-user": m.userId },
        avatar(m.name || "?", { small: true }),
        h(
          "div",
          { class: "member-info" },
          h(
            "div",
            { class: "member-name" },
            h("span", { class: m.name ? "" : "unnamed", text: name }),
            m.isOwner ? h("span", { class: "badge owner", text: "chủ phòng" }) : null,
            m.userId === state.myId ? h("span", { class: "badge you", text: "Bạn" }) : null,
          ),
          h("code", { class: "member-id", text: m.userId }),
        ),
        remove,
      );
    }),
  );
  el.addMember.hidden = !iOwn;
  el.deleteRoom.hidden = !iOwn;
  el.leaveRoom.hidden = iOwn;
}

async function removeMember(m) {
  if (!confirm(`Bớt ${m.name || m.userId} khỏi phòng?`)) return;
  membersError("");
  try {
    await api("DELETE", roomPath(state.session, `/members/${encodeURIComponent(m.userId)}`));
  } catch (err) {
    if (lostAccess(err, { room: false })) return;
    membersError(errorText(err));
  }
  await refreshMembers();
  loadRooms();
}

el.addMember.addEventListener("submit", async (e) => {
  e.preventDefault();
  const userId = el.addMemberId.value.trim();
  if (!userId) return membersError("Nhập user id của người cần thêm.");
  membersError("");
  try {
    await api("POST", roomPath(state.session, "/members"), { userId });
    el.addMemberId.value = "";
  } catch (err) {
    // A 404 here is usually "Không có user này"; refreshing the list tells whether the room itself is gone.
    if (lostAccess(err, { room: false })) return;
    membersError(errorText(err));
  }
  await refreshMembers();
  loadRooms();
});

/** Leave or delete the open room myself, then go back to the lobby. */
async function quitRoom(request, done) {
  const slug = state.session;
  state.leaving = slug;
  try {
    await request(slug);
  } catch (err) {
    state.leaving = "";
    if (!lostAccess(err)) membersError(errorText(err));
    return;
  }
  state.leaving = "";
  if (state.session !== slug) return;
  closeMembers();
  disconnect();
  state.rooms = state.rooms.filter((r) => r.slug !== slug);
  showLobby();
  toast(done);
  loadRooms();
}

el.leaveRoom.addEventListener("click", () => {
  if (!confirm("Rời phòng này? Bạn sẽ không vào lại được nếu chủ phòng không thêm lại.")) return;
  quitRoom((slug) => api("DELETE", roomPath(slug, `/members/${encodeURIComponent(state.myId ?? "")}`)), "Đã rời phòng.");
});

el.deleteRoom.addEventListener("click", () => {
  const room = currentRoom();
  if (!confirm(`Xóa phòng "${roomTitle(room, state.session)}"? Toàn bộ tin nhắn sẽ mất, mọi thành viên bị đưa ra.`)) return;
  quitRoom((slug) => api("DELETE", roomPath(slug)), "Đã xóa phòng.");
});

el.membersBtn.addEventListener("click", openMembers);
el.membersClose.addEventListener("click", closeMembers);

/* ------------------------------------------------------------------ */
/* Session lifecycle                                                   */
/* ------------------------------------------------------------------ */

function resetThread() {
  queue = [];
  el.messages.replaceChildren();
  el.live.replaceChildren();
  pendingBox.replaceChildren();
  state.group = null;
  state.lastDay = "";
  state.count = 0;
  state.live = { busy: false, tools: [] };
  el.stop.hidden = true;
  state.settledText = "";
  state.stickToBottom = true;
  if (stream.raf) cancelAnimationFrame(stream.raf);
  Object.assign(stream, { target: "", shown: 0, raf: 0, view: null });
  stream.toolCards.clear();
  shownCalls.clear();
  el.jump.hidden = true;
  el.typing.hidden = true;
  el.presence.replaceChildren();
  updateEmpty();
}

el.stop.addEventListener("click", async () => {
  const client = state.client;
  if (!client) return;
  el.stop.disabled = true;
  try {
    await client.abort();
  } catch (err) {
    if (state.client === client && !lostAccess(err)) toast(`Không dừng được${err?.message ? ` (${err.message})` : ""}.`);
  } finally {
    el.stop.disabled = false;
  }
});

/** SSE `reset`: the server could not fill a gap. Drop rendered messages (keep pending sends and presence); the snapshot follows. */
function onReset() {
  queue = [];
  shownCalls.clear();
  mutate(() => {
    el.messages.replaceChildren();
    state.group = null;
    state.lastDay = "";
    state.count = 0;
    state.stickToBottom = true;
  });
}

/** The open room was deleted or I was removed from it: back to the room list, as the server lists it now. */
function onSessionLost() {
  const slug = state.session;
  closeMembers();
  disconnect();
  state.rooms = state.rooms.filter((r) => r.slug !== slug);
  showLobby({ lost: true });
  toast(LOST_ROOM);
  loadRooms();
}

function disconnect() {
  state.outbox?.close();
  state.outbox = null;
  state.client?.close();
  state.client = null;
}

/** Join `slug`. Rejects with the client error; null when a later `enterSession` took over. */
async function connect(slug) {
  disconnect();
  // A user is named by the server from its token; the admin is online and sends as "admin".
  const client = createChatClient({ baseUrl: location.origin, session: slug, token: state.token, ...(state.admin ? { name: "admin" } : {}) });
  client.on("message", onMessage);
  client.on("reset", onReset);
  client.on("live", onLive);
  client.on("deleted", () => {
    if (state.client === client && state.leaving !== slug) onSessionLost();
  });
  client.on("presence", onPresence);
  client.on("status", onStatus);
  client.on("error", (err) => {
    if (state.client !== client) return;
    // SSE auth failure (token rotated): the client has stopped reconnecting.
    if (lostAccess(err)) return;
    if (err && !("retryInMs" in err)) console.warn("[chat]", err);
  });
  // Assign before awaiting so a session switch mid-join can tell this client is stale.
  state.client = client;
  const outbox = createOutbox(client, {
    name: state.name,
    // Not called once this room is left: a late refusal must not close the room the person has moved to.
    onFailed: (item, err) => {
      if (!lostAccess(err)) failPending(outbox, item, `Không gửi được${err?.message ? ` (${err.message})` : ""}.`);
    },
    onCancelled: (item) => failPending(outbox, item, "Đã hủy."),
  });
  state.outbox = outbox;
  try {
    await client.join();
  } catch (err) {
    client.close();
    if (state.client !== client) return null; // superseded: the newer session owns the UI
    disconnect();
    throw err;
  }
  if (state.client !== client) {
    client.close();
    return null;
  }
  return client;
}

/**
 * @param {string} slug
 * @param {{ fallback?: boolean }} [opts] fallback=false on the rollback call, so A<->B can't ping-pong while the server is down.
 */
async function enterSession(slug, { fallback = true } = {}) {
  const prev = state.session;
  resetThread();
  state.session = slug;
  showRoomView(true);
  renderRoomHeader();
  renderSessions();
  onStatus({ status: "connecting" });
  try {
    if (!(await connect(slug))) return; // superseded by a later enterSession
    setSessionInUrl(slug);
    el.input.focus();
  } catch (err) {
    if (lostAccess(err)) return;
    toast(errorText(err));
    if (fallback && prev && prev !== slug) enterSession(prev, { fallback: false });
    else showLobby();
  }
}

/** The address bar holds the open room, never a token. */
function setSessionInUrl(slug) {
  const url = new URL(location.href);
  if (slug) url.searchParams.set("session", slug);
  else url.searchParams.delete("session");
  history.replaceState(null, "", url);
}

/* ------------------------------------------------------------------ */
/* Screens                                                             */
/* ------------------------------------------------------------------ */

function showScreen(which) {
  el.loginScreen.hidden = which !== "login";
  el.nameScreen.hidden = which !== "name";
  el.chatScreen.hidden = which !== "chat";
}

/** Room view (thread + composer) or the lobby (no room open). */
function showRoomView(on) {
  el.lobby.hidden = on;
  el.thread.hidden = !on;
  el.composerWrap.hidden = !on;
  el.room.hidden = !on;
  el.presence.hidden = !on;
  if (!on) el.membersBtn.hidden = true;
}

function showLobby({ lost = false } = {}) {
  disconnect();
  resetThread();
  state.session = "";
  setSessionInUrl("");
  showRoomView(false);
  el.lobbyTitle.textContent = lost ? "Không còn phòng này" : "Chưa chọn phòng";
  el.lobbyText.textContent = state.admin
    ? lost
      ? LOST_ROOM
      : "Mở phòng từ dashboard."
    : lost
      ? `${LOST_ROOM} Chọn phòng khác hoặc tạo phòng mới.`
      : "Chọn một phòng trong danh sách, hoặc tạo phòng mới.";
  el.lobbyNew.hidden = state.admin;
  renderSessions();
  updateTitle();
}

function showChat() {
  showScreen("chat");
  // The admin came for one room: no room list, no rename, no user id, no log out.
  for (const node of [el.newRoom, el.roomsLabel, el.sessionList, el.idRow, el.logout]) node.hidden = state.admin;
  renderMe();
  renderSessions();
  autosize();
}

function showLogin(error = "") {
  closeMembers();
  showScreen("login");
  el.loginError.textContent = error;
  el.loginError.hidden = !error;
  setLoading(el.loginSubmit, false);
  requestAnimationFrame(() => el.loginToken.focus());
  document.title = "Chat · pi agent";
}

/** Ask for my name: the first time (no way back), or from the sidebar to rename (with Hủy). */
function showName(error = "") {
  closeSidebar();
  showScreen("name");
  el.nameInput.value = state.name;
  el.nameCancel.hidden = !state.name;
  el.nameError.textContent = error;
  el.nameError.hidden = !error;
  setLoading(el.nameSubmit, false);
  requestAnimationFrame(() => el.nameInput.focus());
}

function setLoading(button, on) {
  button.disabled = on;
  button.classList.toggle("is-loading", on);
}

/** Forget the token (an admin's dashboard token stays where the dashboard keeps it) and go to the login screen. */
function signOut(error = "") {
  disconnect();
  clearInterval(refreshTimer);
  if (!state.admin) store.set(KEY.userToken, "");
  Object.assign(state, { token: "", admin: false, rooms: [], session: "", name: "", myId: null, leaving: "" });
  resetThread();
  setSessionInUrl("");
  el.loginToken.value = "";
  showLogin(error);
}

el.loginForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const token = el.loginToken.value.trim();
  el.loginToken.removeAttribute("aria-invalid");
  if (!TOKEN_RE.test(token)) {
    el.loginToken.setAttribute("aria-invalid", "true");
    el.loginToken.focus();
    el.loginError.textContent = token ? "Token không đúng dạng (bắt đầu bằng ut_)." : "Nhập token của bạn.";
    el.loginError.hidden = false;
    return;
  }
  el.loginError.hidden = true;
  start(token);
});

el.nameForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = el.nameInput.value.trim();
  el.nameInput.removeAttribute("aria-invalid");
  const fail = (msg) => {
    el.nameInput.setAttribute("aria-invalid", "true");
    el.nameInput.focus();
    el.nameError.textContent = msg;
    el.nameError.hidden = false;
  };
  if (!NAME_RE.test(name)) return fail(BAD_NAME);
  if (name === state.name) return backToChat(false);
  setLoading(el.nameSubmit, true);
  let me;
  try {
    me = await api("PUT", "/api/me", { name });
  } catch (err) {
    setLoading(el.nameSubmit, false);
    if (!lostAccess(err, { room: false })) fail(errorText(err));
    return;
  }
  setLoading(el.nameSubmit, false);
  const first = !state.name;
  state.name = typeof me?.name === "string" ? me.name : name;
  if (first) openApp();
  else backToChat(true);
});

el.nameCancel.addEventListener("click", () => backToChat(false));

/** After renaming: own messages and presence go by the name, so the open room is joined again under the new one. */
function backToChat(renamed) {
  showChat();
  if (renamed && state.session) enterSession(state.session);
}

/** Log in with a user token: who am I, then the name form or the rooms. */
async function start(token) {
  state.token = token;
  state.admin = false;
  setLoading(el.loginSubmit, true);
  let me;
  try {
    me = await api("GET", "/api/me");
  } catch (err) {
    if (lostAccess(err, { room: false })) return;
    el.loginToken.value = token; // the server is unreachable: keep it for another try
    showLogin(errorText(err));
    return;
  }
  store.set(KEY.userToken, token);
  state.myId = me?.id ?? null;
  state.name = me?.name ?? "";
  if (!state.name) return showName();
  openApp();
}

/** The chat screen: the room list, then the room in the link if I am in it. */
async function openApp() {
  const wanted = new URL(location.href).searchParams.get("session") || "";
  showChat();
  showLobby();
  startRefresh();
  if (wanted) setSessionInUrl(wanted); // showLobby dropped it; keep it until the list says
  await loadRooms();
  if (!state.token) return; // signed out meanwhile
  if (!wanted) return;
  if (state.rooms.some((r) => r.slug === wanted)) enterSession(wanted);
  else {
    setSessionInUrl("");
    showLobby({ lost: true });
    toast(LOST_ROOM);
  }
}

/** "Mở chat" in the dashboard: that one room, with the admin's own login. */
function enterAsAdmin(token, slug) {
  Object.assign(state, { token, admin: true, myId: null, name: "admin", rooms: [] });
  showChat();
  enterSession(slug);
}

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

function boot() {
  applyTheme(document.documentElement.dataset.theme === "dark" ? "dark" : "light");
  for (const key of OLD_KEYS) store.set(key, "");
  const url = new URL(location.href);
  const linkToken = (url.searchParams.get("token") || "").trim();
  if (url.searchParams.has("token")) {
    url.searchParams.delete("token");
    history.replaceState(null, "", url);
  }
  if (linkToken) {
    if (!TOKEN_RE.test(linkToken)) return showLogin("Link không chứa token hợp lệ. Hãy dán token của bạn.");
    store.set(KEY.userToken, linkToken);
  }
  const userToken = store.get(KEY.userToken) || "";
  const session = url.searchParams.get("session") || "";
  if (!userToken && session) {
    const dashboardToken = store.get(KEY.dashboardToken);
    if (dashboardToken) return enterAsAdmin(dashboardToken, session);
  }
  if (TOKEN_RE.test(userToken)) return start(userToken);
  store.set(KEY.userToken, "");
  showLogin();
}

boot();
