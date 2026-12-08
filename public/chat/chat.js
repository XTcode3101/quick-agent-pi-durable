// Full-screen multiplayer chat UI for pi agent sessions. Vanilla JS, no build step.
// Markdown: window.marked + window.DOMPurify + window.hljs (vendor scripts, loaded with `defer` before this module).
import { createChatClient, createOutbox } from "/assets/chat-core.js";

/** Chat ids look like this; anything else (such as a mistyped dashboard token) is never sent, stored or put in the URL. */
const CHAT_ID_RE = /^w_[a-zA-Z0-9_-]+$/;
const BAD_ID = "Mã chat không đúng hoặc đã bị xóa.";
const LOST_ROOM = "Phòng này đã bị xóa hoặc không còn dành cho bạn.";
const GROUP_WINDOW_MS = 2 * 60 * 1000;
const KEY = {
  name: "pichat:name",
  chatId: "pichat:chat-id",
  /** Written by the dashboard; only read here, and never copied elsewhere. */
  dashboardToken: "pichat:dashboard-token",
  theme: "pichat:theme",
};

const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
const el = {
  joinScreen: $("join-screen"),
  joinForm: /** @type {HTMLFormElement} */ ($("join-form")),
  joinIdField: $("join-id-field"),
  joinId: /** @type {HTMLInputElement} */ ($("join-id")),
  joinSessionField: $("join-session-field"),
  joinSession: /** @type {HTMLSelectElement} */ ($("join-session")),
  joinName: /** @type {HTMLInputElement} */ ($("join-name")),
  joinError: $("join-error"),
  joinSubmit: /** @type {HTMLButtonElement} */ ($("join-submit")),
  chatScreen: $("chat-screen"),
  sidebar: $("sidebar"),
  sidebarClose: $("sidebar-close"),
  backdrop: $("backdrop"),
  menu: $("menu"),
  sessionList: $("session-list"),
  me: $("me"),
  leave: $("leave"),
  roomName: $("room-name"),
  roomStatus: $("room-status"),
  presence: $("presence"),
  copyInvite: $("copy-invite"),
  themeToggle: $("theme-toggle"),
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
  session: "",
  name: store.get(KEY.name) || "",
  /** What the requests carry: the chat id, or the dashboard token of an admin who opened a session from there. */
  token: "",
  /** The chat id in use; "" for the admin. */
  chatId: "",
  /** Sessions the server lists for this token. */
  sessions: /** @type {string[]} */ ([]),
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
  const base = state.session ? `#${state.session} · pi agent` : "Chat · pi agent";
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
/* Header: presence, status, invite, theme                             */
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

el.copyInvite.addEventListener("click", async () => {
  const url = new URL("/chat", location.origin);
  url.searchParams.set("id", state.chatId);
  url.searchParams.set("session", state.session);
  const ok = await copyText(url.toString());
  toast(ok ? "Đã sao chép link mời" : url.toString());
});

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
/* Sidebar                                                             */
/* ------------------------------------------------------------------ */

function renderSessions() {
  el.sessionList.replaceChildren();
  for (const slug of state.sessions) {
    const item = h(
      "button",
      { class: `session-item${slug === state.session ? " active" : ""}`, type: "button", "aria-current": slug === state.session ? "page" : null },
      icon("hash"),
      h("span", { class: "label", text: slug }),
    );
    item.addEventListener("click", () => {
      closeSidebar();
      if (slug !== state.session) enterSession(slug);
    });
    el.sessionList.append(item);
  }
}

function renderMe() {
  el.me.replaceChildren(avatar(state.name, { small: true }), h("span", { class: "name", text: state.name }));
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

el.leave.addEventListener("click", () => {
  disconnect();
  showJoin({ session: state.session });
});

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

/**
 * Handle an error that says the access is gone, not that a request failed; false for any other error.
 * 401: the chat id (or the dashboard token) is no longer valid. 403 and 404: this session is gone for us.
 */
function lostAccess(err) {
  const status = /** @type {any} */ (err)?.status;
  if (status === 401) askForId(state.chatId ? BAD_ID : "Hãy đăng nhập lại dashboard, hoặc nhập mã chat.");
  else if (status === 403 || status === 404) onSessionLost();
  else return false;
  return true;
}

/** The current session was deleted or taken from this chat id: back to the choice of the others, as the server lists them now. */
async function onSessionLost() {
  disconnect();
  state.sessions = state.sessions.filter((s) => s !== state.session);
  state.session = "";
  forgetLinkedSession();
  showJoin({ error: LOST_ROOM });
  setJoinLoading(true);
  try {
    state.sessions = await fetchSessions();
  } catch (err) {
    if (/** @type {any} */ (err)?.status === 401) return lostAccess(err);
    /* unreachable: the list from before has to do */
  }
  showJoin({ error: LOST_ROOM });
}

function forgetLinkedSession() {
  const url = new URL(location.href);
  url.searchParams.delete("session");
  history.replaceState(null, "", url);
}

/** Slugs of the sessions this token opens. */
async function fetchSessions() {
  const res = await fetch("/api/sessions", { headers: { Authorization: `Bearer ${state.token}` } });
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
  return (await res.json()).map((s) => s.slug);
}

/** Drop the rejected token and ask for a chat id. */
function askForId(error) {
  disconnect();
  if (state.chatId && store.get(KEY.chatId) === state.chatId) store.set(KEY.chatId, "");
  state.token = state.chatId = "";
  state.sessions = [];
  showJoin({ error });
}

function disconnect() {
  state.outbox?.close();
  state.outbox = null;
  state.client?.close();
  state.client = null;
}

/**
 * Join `slug` as `state.name`. Rejects with the client error.
 */
async function connect(slug) {
  disconnect();
  const client = createChatClient({ baseUrl: location.origin, session: slug, name: state.name, token: state.token });
  client.on("message", onMessage);
  client.on("reset", onReset);
  client.on("live", onLive);
  client.on("deleted", () => {
    if (state.client === client) onSessionLost();
  });
  client.on("presence", onPresence);
  client.on("status", onStatus);
  client.on("error", (err) => {
    if (state.client !== client) return;
    // SSE auth failure (id deleted, token changed): the client has stopped reconnecting.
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
  el.roomName.textContent = slug;
  onStatus({ status: "connecting" });
  showChat();
  try {
    if (!(await connect(slug))) return; // superseded by a later enterSession
    renderSessions();
    syncUrl();
    updateTitle();
    el.input.focus();
  } catch (err) {
    if (lostAccess(err)) return;
    toast(errorText(err));
    if (fallback && prev && prev !== slug) enterSession(prev, { fallback: false });
    else showJoin({ session: slug, error: errorText(err) });
  }
}

function errorText(err) {
  const status = /** @type {any} */ (err)?.status;
  if (status === 400) return "Tên không hợp lệ.";
  if (status) return `Server trả lỗi ${status}${err.message && !/^HTTP/.test(err.message) ? `: ${err.message}` : ""}.`;
  return "Không kết nối được server. Kiểm tra mạng rồi thử lại.";
}

/** The address bar holds a link that can be opened again: the chat id and the session, never the dashboard token. */
function syncUrl() {
  const url = new URL(location.href);
  url.searchParams.set("session", state.session);
  if (state.chatId) url.searchParams.set("id", state.chatId);
  url.searchParams.delete("name");
  history.replaceState(null, "", url);
}

/** Get the sessions this token opens, then enter the one in the link or the only one; otherwise let the person choose. */
async function openRooms() {
  if (state.chatId && !CHAT_ID_RE.test(state.chatId)) return askForId(BAD_ID);
  setJoinLoading(true);
  try {
    state.sessions = await fetchSessions();
  } catch (err) {
    if (!lostAccess(err)) showJoin({ error: errorText(err) });
    return;
  }
  if (state.chatId) store.set(KEY.chatId, state.chatId);
  const wanted = new URL(location.href).searchParams.get("session") || "";
  const unlisted = wanted && !state.sessions.includes(wanted);
  if (unlisted) forgetLinkedSession();
  if (!state.sessions.length) {
    return showJoin({ error: state.chatId ? "Mã chat này chưa có phòng nào." : "Chưa có phòng nào. Hãy tạo session trong dashboard." });
  }
  if (unlisted) return showJoin({ error: LOST_ROOM });
  const slug = wanted || (state.sessions.length === 1 ? state.sessions[0] : "");
  if (slug && state.name) return enterSession(slug);
  showJoin({ session: slug });
}

/* ------------------------------------------------------------------ */
/* Screens                                                             */
/* ------------------------------------------------------------------ */

function showChat() {
  el.joinScreen.hidden = true;
  el.chatScreen.hidden = false;
  el.copyInvite.hidden = !state.chatId; // the admin has no link to give away: those are in the dashboard
  renderMe();
  renderSessions();
  autosize();
}

/** The form asks for what is missing: the chat id while there are no sessions to enter, a session when there is a choice, the name. */
function showJoin({ session = "", error = "" } = {}) {
  const needId = !state.token || (Boolean(state.chatId) && !state.sessions.length);
  el.chatScreen.hidden = true;
  el.joinScreen.hidden = false;
  el.joinIdField.hidden = !needId;
  el.joinId.value = state.chatId;
  el.joinSession.replaceChildren(...state.sessions.map((s) => h("option", { value: s, text: s })));
  if (session) el.joinSession.value = session;
  // After losing a session the one that is left is named too, so nobody enters it unaware.
  el.joinSessionField.hidden = state.sessions.length < (error ? 1 : 2);
  el.joinName.value = state.name || el.joinName.value;
  el.joinError.textContent = error;
  el.joinError.hidden = !error;
  setJoinLoading(false);
  const focus = needId ? el.joinId : !el.joinName.value ? el.joinName : el.joinSessionField.hidden ? el.joinSubmit : el.joinSession;
  requestAnimationFrame(() => focus.focus());
  updateTitle();
}

function setJoinLoading(on) {
  el.joinSubmit.disabled = on;
  el.joinSubmit.classList.toggle("is-loading", on);
}

el.joinForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const name = el.joinName.value.trim();
  el.joinId.removeAttribute("aria-invalid");
  el.joinName.removeAttribute("aria-invalid");
  const fail = (input, msg) => {
    input.setAttribute("aria-invalid", "true");
    input.focus();
    el.joinError.textContent = msg;
    el.joinError.hidden = false;
  };
  if (!el.joinIdField.hidden) {
    const id = el.joinId.value.trim();
    if (!CHAT_ID_RE.test(id)) return fail(el.joinId, id ? BAD_ID : "Nhập mã chat.");
    state.token = state.chatId = id;
  }
  if (!name || name.length > 40) return fail(el.joinName, "Nhập tên của bạn (tối đa 40 ký tự).");
  state.name = name;
  store.set(KEY.name, name);
  el.joinError.hidden = true;
  if (el.joinSession.value) enterSession(el.joinSession.value);
  else openRooms();
});

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

function boot() {
  applyTheme(document.documentElement.dataset.theme === "dark" ? "dark" : "light");
  const params = new URL(location.href).searchParams;
  const urlName = (params.get("name") || "").trim();
  if (urlName && urlName.length <= 40) {
    state.name = urlName;
    store.set(KEY.name, urlName);
  }
  const urlId = (params.get("id") || "").trim();
  // "Mở chat" in the dashboard: a session without an id, opened with the admin's own login.
  const dashboardToken = !urlId && params.get("session") ? store.get(KEY.dashboardToken) : null;
  if (!dashboardToken) state.chatId = urlId || store.get(KEY.chatId) || "";
  state.token = dashboardToken || state.chatId;
  if (state.token) openRooms();
  else showJoin();
}

boot();
