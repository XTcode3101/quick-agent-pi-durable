/**
 * widget.js — embeddable pi-durable-agent chat box.
 *
 *   <script src="https://agent.example:3031/widget.js"
 *           data-widget-id="w_..." data-name="khach" data-title="Hỗ trợ"
 *           data-position="right" data-color="#4f46e5" defer></script>
 *
 * `data-widget-id` is a chat id, created in the dashboard (Chat & Widget tab). It doubles as the access token: it opens
 * only the sessions chosen for it there, the same ones as the `/chat?id=...` link. `data-session` may pick one of them directly.
 *
 * Optional `data-base="https://agent.example:3031"` overrides the server URL (renamed/proxied script).
 *
 * A CLASSIC script (not a module), so `document.currentScript` is available while it runs: the server base URL
 * is taken from this tag's `src`, and the chat client is loaded with a dynamic `import()` of
 * `<base>/assets/chat-core.js` (served with CORS). One script tag is all an embedder needs.
 *
 * All UI lives in an open Shadow DOM with its own CSS; the host element resets inherited styles (`all: initial`),
 * so the page's CSS cannot leak in. Message text is only ever set via `textContent` (no markdown, no innerHTML).
 *
 * Page API: window.PiChat.open() / .close() / .setName(name) / .setSession(slug).
 */
(function () {
  "use strict";

  if (window.PiChat && window.PiChat.__loaded) return;

  // Must be read synchronously: `currentScript` is null once this top-level run ends.
  const script =
    /** @type {HTMLScriptElement | null} */ (document.currentScript) ||
    /** @type {HTMLScriptElement | null} */ (document.querySelector('script[src*="widget.js"]'));
  if (!script || !script.src) {
    console.error("[pichat] cannot locate the widget <script> tag");
    return;
  }
  const ds = script.dataset;
  /**
   * Server base URL: `data-base` when given (script renamed, proxied or served from a CDN), otherwise the
   * directory of this script's `src` (`https://agent:3031/widget.js` -> `https://agent:3031`). http(s) only.
   */
  function resolveBase() {
    if (ds.base) {
      try {
        const u = new URL(ds.base, location.href);
        if (u.protocol === "http:" || u.protocol === "https:") return u;
        console.error("[pichat] data-base must be an http(s) URL; falling back to the script URL");
      } catch {
        console.error("[pichat] invalid data-base; falling back to the script URL");
      }
    }
    return new URL(".", new URL(script.src, location.href));
  }
  const baseParsed = resolveBase();
  baseParsed.search = "";
  baseParsed.hash = "";
  const baseUrl = baseParsed.href.replace(/\/+$/, "");

  const SLUG_RE = /^[a-zA-Z0-9_-]{1,64}$/;
  const NAME_RE = /^[^\[\]\r\n]{1,40}$/;
  const DEFAULT_COLOR = "#4f46e5";
  const STORE_KEY = `pichat:${location.origin}`;
  /** The page fixes both session and name (the dashboard's own chat box). */
  const pageFixed = Boolean(ds.session && SLUG_RE.test(ds.session) && ds.name && NAME_RE.test(ds.name.trim()));

  /* ---------------------------------------------------------------- */
  /* Storage                                                          */
  /* ---------------------------------------------------------------- */

  function loadStore() {
    try {
      const v = JSON.parse(localStorage.getItem(STORE_KEY) || "{}");
      return v && typeof v === "object" ? v : {};
    } catch {
      return {};
    }
  }
  function saveStore(patch) {
    // Such a page must not overwrite what the visitor remembered for this origin (for example from /widget-demo).
    if (pageFixed) return;
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({ ...loadStore(), ...patch }));
    } catch {
      /* storage disabled */
    }
  }
  const stored = loadStore();
  const cfg = {
    // Only a session the page names (data-session) is trusted up front; a remembered one is checked against the
    // sessions the server allows this widget (see `start`).
    session: ds.session && SLUG_RE.test(ds.session) ? ds.session : "",
    name: ds.name && NAME_RE.test(ds.name.trim()) ? ds.name.trim() : NAME_RE.test(stored.name || "") ? stored.name : "",
    title: ds.title || "Trò chuyện",
    position: ds.position === "left" ? "left" : "right",
    color: ds.color && window.CSS && CSS.supports("color", ds.color) ? ds.color : DEFAULT_COLOR,
    widgetId: ds.widgetId ? ds.widgetId.trim() : "",
  };
  /** Sessions the server allows this widget; filled by `start` when no session is fixed yet. */
  let allowed = [];

  /* ---------------------------------------------------------------- */
  /* DOM helpers                                                      */
  /* ---------------------------------------------------------------- */

  /**
   * @param {string} tag
   * @param {Record<string, string>} [attrs]
   * @param {(Node | string | null | undefined)[]} [children]
   */
  function h(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) for (const k of Object.keys(attrs)) node.setAttribute(k, attrs[k]);
    if (children) for (const c of children) if (c != null) node.append(typeof c === "string" ? document.createTextNode(c) : c);
    return node;
  }
  const SVG_NS = "http://www.w3.org/2000/svg";
  /** @param {string[]} paths */
  function icon(paths, size) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    for (const d of paths) {
      const p = document.createElementNS(SVG_NS, "path");
      p.setAttribute("d", d);
      svg.append(p);
    }
    return svg;
  }
  const ICON_CHAT = ["M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"];
  const ICON_CLOSE = ["M18 6 6 18", "M6 6l12 12"];
  const ICON_STOP = ["M7 7h10v10H7z"];
  const ICON_SEND = ["M22 2 11 13", "M22 2 15 22l-4-9-9-4 20-7z"];

  /* ---------------------------------------------------------------- */
  /* Styles (all inside the shadow root)                              */
  /* ---------------------------------------------------------------- */

  const CSS_TEXT = `
:host { all: initial !important; }
*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; border: 0; font: inherit; color: inherit; background: none; }
.root {
  --c: ${DEFAULT_COLOR};
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  font-size: 14px; line-height: 1.4; color: #111827; font-weight: 400; font-style: normal;
  letter-spacing: normal; text-align: left; text-transform: none; direction: ltr;
  -webkit-font-smoothing: antialiased;
}
button { cursor: pointer; display: inline-flex; align-items: center; justify-content: center; user-select: none; }
button:focus-visible { outline: 2px solid var(--c); outline-offset: 2px; }
input:focus-visible { outline: none; }
.fab {
  position: fixed; bottom: 20px; width: 56px; height: 56px; border-radius: 50%;
  background: var(--c); color: #fff; box-shadow: 0 6px 20px rgba(0,0,0,.25);
  z-index: 2147483646; transition: transform .15s ease;
}
.fab:hover { transform: scale(1.06); }
.root.right .fab { right: 20px; } .root.left .fab { left: 20px; }
.dot {
  position: absolute; top: 2px; right: 2px; width: 14px; height: 14px; border-radius: 50%;
  background: #ef4444; border: 2px solid #fff; display: none;
}
.fab.unread .dot { display: block; }
.panel {
  position: fixed; bottom: 88px; width: 360px; height: 520px; max-height: calc(100vh - 108px);
  background: #fff; border-radius: 14px; box-shadow: 0 12px 40px rgba(0,0,0,.28);
  display: none; flex-direction: column; overflow: hidden; z-index: 2147483647;
}
.root.right .panel { right: 20px; } .root.left .panel { left: 20px; }
.root.open .panel { display: flex; }
.head {
  flex: none; display: flex; align-items: center; gap: 10px; padding: 12px 12px 12px 16px;
  background: var(--c); color: #fff;
}
.head-text { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.title { font-weight: 600; font-size: 15px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sub { font-size: 12px; opacity: .85; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.close { width: 32px; height: 32px; border-radius: 8px; color: #fff; flex: none; }
.close:hover { background: rgba(255,255,255,.18); }
.banner { flex: none; display: none; padding: 6px 12px; font-size: 12px; background: #fef3c7; color: #92400e; text-align: center; }
.banner.show { display: block; }
.list { flex: 1; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 8px; background: #f9fafb; }
.row { display: flex; flex-direction: column; align-items: flex-start; max-width: 85%; }
.row.me { align-self: flex-end; align-items: flex-end; }
.who { font-size: 11px; color: #6b7280; margin: 0 6px 2px; }
.bubble {
  padding: 8px 12px; border-radius: 14px; background: #fff; border: 1px solid #e5e7eb;
  white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word;
}
.row.me .bubble { background: var(--c); color: #fff; border-color: transparent; border-bottom-right-radius: 4px; }
.row.pending .bubble { opacity: .55; }
.pendings { display: contents; }
.fail { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 2px 8px; margin-top: 2px; font-size: 12px; color: #b91c1c; overflow-wrap: anywhere; }
.fail button { color: var(--c); font-weight: 600; }
.row.other .bubble { border-bottom-left-radius: 4px; }
.row.agent .bubble { background: #eef2ff; border-color: #e0e7ff; border-bottom-left-radius: 4px; }
.sys { align-self: center; max-width: 90%; text-align: center; font-size: 11.5px; color: #6b7280; white-space: pre-wrap; overflow-wrap: anywhere; }
.sys.err { color: #b91c1c; }
.tool { align-self: flex-start; font-size: 11.5px; color: #6b7280; padding: 2px 6px; }
.tool.err { color: #b91c1c; }
.caret { display: inline-block; width: 2px; height: 1em; vertical-align: -2px; margin-left: 1px; background: currentColor; animation: blink 1s steps(1) infinite; }
@keyframes blink { 50% { opacity: 0; } }
.typing { display: inline-flex; gap: 4px; padding: 12px 14px; }
.typing span { width: 7px; height: 7px; border-radius: 50%; background: #9ca3af; animation: bounce 1.2s infinite ease-in-out; }
.typing span:nth-child(2) { animation-delay: .15s; } .typing span:nth-child(3) { animation-delay: .3s; }
@keyframes bounce { 0%, 80%, 100% { transform: translateY(0); opacity: .5; } 40% { transform: translateY(-4px); opacity: 1; } }
.compose { flex: none; display: flex; gap: 8px; padding: 10px; border-top: 1px solid #e5e7eb; background: #fff; }
.input {
  flex: 1; min-width: 0; height: 38px; padding: 0 12px; border: 1px solid #d1d5db; border-radius: 19px;
  background: #fff; color: #111827; font-size: 14px; outline: none;
}
.input:focus { border-color: var(--c); }
.send { width: 38px; height: 38px; border-radius: 50%; background: var(--c); color: #fff; flex: none; }
.send:disabled { opacity: .5; cursor: default; }
.send[hidden] { display: none; }
.form { flex: 1; overflow-y: auto; padding: 20px 16px; display: flex; flex-direction: column; gap: 12px; background: #f9fafb; }
.form p { font-size: 13px; color: #4b5563; }
.form label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: #374151; font-weight: 500; }
.form .input { flex: none; border-radius: 8px; height: 36px; }
.form .err { font-size: 12px; color: #b91c1c; min-height: 1em; }
.btn { height: 38px; border-radius: 8px; background: var(--c); color: #fff; font-weight: 600; padding: 0 16px; }
[hidden] { display: none !important; }
@media (max-width: 479.98px) {
  .panel { inset: 0 !important; width: 100%; height: 100%; max-height: none; border-radius: 0; }
  .root.open .fab { display: none; }
}
`;

  /* ---------------------------------------------------------------- */
  /* Build the shell                                                  */
  /* ---------------------------------------------------------------- */

  const host = document.createElement("pi-chat-widget");
  // Inline + !important beats any page selector (e.g. `* { ... }`); `all: initial` stops inherited fonts/colors.
  host.setAttribute(
    "style",
    "all: initial !important; position: fixed !important; width: 0 !important; height: 0 !important; " +
      "bottom: 0 !important; right: 0 !important; z-index: 2147483647 !important; display: block !important;",
  );
  const shadow = host.attachShadow({ mode: "open" });
  shadow.append(h("style", {}, [CSS_TEXT]));

  const root = h("div", { class: `root ${cfg.position}` });
  root.style.setProperty("--c", cfg.color);
  shadow.append(root);

  const fabDot = h("span", { class: "dot", "aria-hidden": "true" });
  const fab = h("button", { class: "fab", type: "button", "aria-label": "Mở hộp chat", "aria-expanded": "false" }, [
    icon(ICON_CHAT, 26),
    fabDot,
  ]);

  const titleEl = h("div", { class: "title" }, [cfg.title]);
  const subEl = h("div", { class: "sub" }, ["Đang kết nối..."]);
  const closeBtn = h("button", { class: "close", type: "button", "aria-label": "Đóng hộp chat" }, [icon(ICON_CLOSE, 18)]);
  const head = h("div", { class: "head" }, [h("div", { class: "head-text" }, [titleEl, subEl]), closeBtn]);
  const banner = h("div", { class: "banner", role: "status" });

  const list = h("div", { class: "list", role: "log", "aria-live": "polite" });
  const liveSlot = h("div", { class: "row agent other", hidden: "" });
  /** Own messages without an entry yet, below the running answer. */
  const pendingBox = h("div", { class: "pendings" });
  const input = /** @type {HTMLInputElement} */ (
    h("input", { class: "input", type: "text", placeholder: "Nhập tin nhắn...", "aria-label": "Tin nhắn", autocomplete: "off", maxlength: "4000" })
  );
  const sendBtn = /** @type {HTMLButtonElement} */ (h("button", { class: "send", type: "submit", "aria-label": "Gửi" }, [icon(ICON_SEND, 18)]));
  const stopBtn = /** @type {HTMLButtonElement} */ (h("button", { class: "send", type: "button", "aria-label": "Dừng", hidden: "" }, [icon(ICON_STOP, 16)]));
  const compose = h("form", { class: "compose" }, [input, stopBtn, sendBtn]);
  const chatView = h("div", { style: "display:contents" }, [list, compose]);

  const formView = h("form", { class: "form", hidden: "" });

  const panel = h("div", { class: "panel", role: "dialog", "aria-label": cfg.title }, [head, banner, chatView, formView]);
  root.append(fab, panel);

  /* ---------------------------------------------------------------- */
  /* State                                                            */
  /* ---------------------------------------------------------------- */

  /** @type {Promise<any> | null} */
  let corePromise = null;
  /** @type {any} */
  let client = null;
  /** Own messages of `client` without an entry yet. @type {any} */
  let outbox = null;
  let generation = 0;
  let isOpen = false;
  let primed = false; // snapshot replay done: from now on, new messages count as unread
  /** id -> element */
  const nodes = new Map();
  let lastSettledAgentText = "";
  const stream = { target: "", shown: 0, raf: 0, bubble: /** @type {HTMLElement | null} */ (null) };

  function loadCore() {
    if (!corePromise) {
      corePromise = import(`${baseUrl}/assets/chat-core.js`).catch((err) => {
        corePromise = null;
        throw err;
      });
    }
    return corePromise;
  }

  function nearBottom() {
    return list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  }
  function scrollToBottom(force) {
    if (force || nearBottom()) list.scrollTop = list.scrollHeight;
  }

  function setUnread(on) {
    fab.classList.toggle("unread", on && !isOpen);
  }

  /* ---------------------------------------------------------------- */
  /* Messages                                                         */
  /* ---------------------------------------------------------------- */

  function toolLabel(msg) {
    const t = msg.tool || {};
    const done = t.result !== null && t.result !== undefined;
    return `Công cụ ${t.name || "tool"}: ${!done ? "đang chạy..." : t.isError ? "lỗi" : "xong"}`;
  }

  function renderMessage(msg) {
    if (msg.kind === "system") return h("div", { class: "sys" }, [msg.text]);
    if (msg.kind === "tool") {
      return h("div", { class: `tool${msg.tool && msg.tool.isError ? " err" : ""}` }, [toolLabel(msg)]);
    }
    const me = msg.kind === "user" && msg.author === cfg.name;
    const agent = msg.kind === "agent";
    const row = h("div", { class: `row ${me ? "me" : "other"}${agent ? " agent" : ""}` });
    if (!me) row.append(h("div", { class: "who" }, [agent ? "Agent" : msg.author]));
    row.append(h("div", { class: "bubble" }, [msg.text]));
    return row;
  }

  function onMessage(msg) {
    // Agent messages with no text (pure tool-call turns) carry nothing to show; an update that empties a shown
    // message removes it.
    if (msg.kind === "agent" && !msg.text.trim()) {
      const old = msg.id ? nodes.get(msg.id) : undefined;
      if (old) {
        old.remove();
        nodes.delete(msg.id);
      }
      return;
    }
    const stick = nearBottom();
    const own = outbox && outbox.settle(msg);
    if (own) own.node.remove();
    const node = renderMessage(msg);
    const prev = msg.id ? nodes.get(msg.id) : undefined;
    if (prev) {
      prev.replaceWith(node);
    } else {
      list.insertBefore(node, liveSlot);
      if (primed && !(msg.kind === "user" && msg.author === cfg.name) && msg.kind !== "tool") setUnread(true);
    }
    if (msg.id) nodes.set(msg.id, node);
    if (msg.kind === "agent") {
      lastSettledAgentText = msg.text;
      resetStream();
      renderLive();
    } else if (msg.kind === "user" && !prev) {
      lastSettledAgentText = ""; // a new turn: an identical answer must stream again
    }
    scrollToBottom(stick);
  }

  function addLocalNote(text, isError) {
    const stick = nearBottom();
    list.insertBefore(h("div", { class: `sys${isError ? " err" : ""}` }, [text]), liveSlot);
    scrollToBottom(stick);
  }

  function sendText(text) {
    if (!outbox) return;
    const node = h("div", { class: "row me pending" }, [h("div", { class: "bubble" }, [text])]);
    pendingBox.append(node);
    scrollToBottom(true);
    void outbox.send({ text, node });
  }

  /** The message did not get through: say why, and offer to send it again. */
  function failPending(box, item, label) {
    const stick = nearBottom();
    const retry = h("button", { type: "button" }, ["Gửi lại"]);
    const discard = h("button", { type: "button" }, ["Bỏ"]);
    item.node.classList.remove("pending");
    item.node.append(h("div", { class: "fail", role: "status" }, [label, retry, discard]));
    const drop = () => {
      item.node.remove();
      box.drop(item);
    };
    discard.addEventListener("click", drop);
    retry.addEventListener("click", () => {
      drop();
      sendText(item.text);
    });
    scrollToBottom(stick);
  }

  /* ---------------------------------------------------------------- */
  /* Live: typing dots and streaming partial                          */
  /* ---------------------------------------------------------------- */

  let live = { busy: false, partial: "" };

  function resetStream() {
    stream.target = "";
    stream.shown = 0;
    if (stream.raf) clearTimeout(stream.raf);
    stream.raf = 0;
  }

  function onLive(state) {
    const busy = Boolean(state && state.busy);
    let partial = busy && typeof state.partial === "string" ? state.partial : "";
    // The final answer is already rendered; a trailing echo of its partial (same turn) must not reappear.
    if (!busy) lastSettledAgentText = "";
    else if (partial && lastSettledAgentText && lastSettledAgentText.startsWith(partial)) partial = "";
    else if (partial) lastSettledAgentText = "";
    live = { busy, partial };
    stopBtn.hidden = !busy;
    if (!partial) resetStream();
    else {
      if (!partial.startsWith(stream.target.slice(0, stream.shown))) stream.shown = 0;
      stream.target = partial;
    }
    renderLive();
  }

  function renderLive() {
    const stick = nearBottom();
    if (!live.busy) {
      liveSlot.hidden = true;
      liveSlot.replaceChildren();
      stream.bubble = null;
      return;
    }
    liveSlot.hidden = false;
    if (!stream.target) {
      stream.bubble = null;
      liveSlot.replaceChildren(
        h("div", { class: "who" }, ["Agent"]),
        h("div", { class: "bubble typing", "aria-label": "Agent đang trả lời" }, [h("span"), h("span"), h("span")]),
      );
    } else {
      if (!stream.bubble) {
        stream.bubble = h("div", { class: "bubble" });
        liveSlot.replaceChildren(h("div", { class: "who" }, ["Agent"]), stream.bubble);
      }
      if (!stream.raf) stream.raf = window.setTimeout(tick, 30);
    }
    scrollToBottom(stick);
  }

  function tick() {
    stream.raf = 0;
    const bubble = stream.bubble;
    if (!bubble || !stream.target) return;
    const backlog = stream.target.length - stream.shown;
    if (backlog > 0) {
      const stick = nearBottom();
      // Timer-driven (not rAF) so it also progresses in background tabs; hidden pages just catch up at once.
      const step = document.hidden ? backlog : Math.max(2, Math.ceil(backlog / 10));
      stream.shown = Math.min(stream.target.length, stream.shown + step);
      const code = stream.target.charCodeAt(stream.shown - 1);
      if (code >= 0xd800 && code <= 0xdbff && stream.shown < stream.target.length) stream.shown++;
      bubble.textContent = stream.target.slice(0, stream.shown);
      bubble.append(h("span", { class: "caret", "aria-hidden": "true" }));
      scrollToBottom(stick);
    }
    if (stream.shown < stream.target.length) stream.raf = window.setTimeout(tick, 30);
  }

  /* ---------------------------------------------------------------- */
  /* Forms: name and session choice, widget not configured            */
  /* ---------------------------------------------------------------- */

  function field(label, value, attrs) {
    const inp = /** @type {HTMLInputElement} */ (h("input", { class: "input", type: "text", autocomplete: "off", ...attrs }));
    inp.value = value || "";
    return { wrap: h("label", {}, [label, inp]), input: inp };
  }

  function showForm(kind, message) {
    stopClient();
    banner.classList.remove("show");
    chatView.hidden = true;
    formView.hidden = false;
    formView.replaceChildren();
    formView.onsubmit = (ev) => ev.preventDefault();
    if (kind === "unconfigured" || kind === "gone") {
      subEl.textContent = "Không khả dụng";
      formView.append(h("p", {}, [kind === "gone" ? "Phòng này đã bị xóa hoặc không còn dành cho bạn." : "Widget chưa được cấu hình hoặc đã bị xóa."]));
      if (!isOpen) setUnread(true);
      return;
    }
    const err = h("div", { class: "err", role: "alert" }, [message || ""]);
    subEl.textContent = "Nhập thông tin để bắt đầu";
    const nm = field("Tên của bạn", cfg.name, { maxlength: "40", placeholder: "vd. khach" });
    // After losing a room the one that is left is named too, so nobody enters it unaware.
    const choose = !cfg.session && allowed.length > (message ? 0 : 1);
    const sel = /** @type {HTMLSelectElement} */ (h("select", { class: "input" }, allowed.map((slug) => h("option", { value: slug }, [slug]))));
    formView.append(
      h("p", {}, [choose ? "Cho biết tên và phòng chat bạn muốn vào." : "Cho biết tên của bạn."]),
      nm.wrap,
      ...(choose ? [h("label", {}, ["Phòng chat", sel])] : []),
      err,
      h("button", { class: "btn", type: "submit" }, ["Vào chat"]),
    );
    formView.onsubmit = (ev) => {
      ev.preventDefault();
      const name = nm.input.value.trim();
      if (!NAME_RE.test(name)) return void (err.textContent = "Tên dài 1-40 ký tự, không chứa [ ] hay xuống dòng.");
      cfg.name = name;
      if (choose) cfg.session = sel.value;
      saveStore({ name, session: cfg.session });
      start();
    };
    setTimeout(() => nm.input.focus(), 0);
  }

  /* ---------------------------------------------------------------- */
  /* Client lifecycle                                                 */
  /* ---------------------------------------------------------------- */

  function stopClient() {
    generation++;
    if (outbox) outbox.close();
    outbox = null;
    if (client) client.close();
    client = null;
  }

  function clearChat() {
    nodes.clear();
    pendingBox.replaceChildren();
    list.replaceChildren(liveSlot, pendingBox);
    live = { busy: false, partial: "" };
    lastSettledAgentText = "";
    resetStream();
    renderLive();
    stopBtn.hidden = true;
    setUnread(false);
    banner.classList.remove("show");
  }

  /** Slugs of the sessions this widget may open (the server lists only those). */
  async function loadAllowed() {
    const res = await fetch(`${baseUrl}/api/sessions`, { headers: { Authorization: `Bearer ${cfg.widgetId}` } });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      // @ts-ignore status for callers
      err.status = res.status;
      throw err;
    }
    const list = await res.json();
    return Array.isArray(list) ? list.map((x) => x && x.slug).filter((x) => typeof x === "string" && SLUG_RE.test(x)) : [];
  }

  async function start() {
    stopClient();
    clearChat();
    if (!cfg.widgetId) return showForm("unconfigured");
    formView.hidden = true;
    chatView.hidden = false;
    subEl.textContent = "Đang kết nối...";
    const gen = generation;
    if (!cfg.session) {
      let slugs;
      try {
        slugs = await loadAllowed();
      } catch (err) {
        if (gen !== generation) return;
        if (err && err.status === 401) return handleUnauthorized();
        subEl.textContent = "Mất kết nối";
        addLocalNote(`Không lấy được danh sách phòng: ${err && err.message ? err.message : err}`, true);
        return;
      }
      if (gen !== generation) return;
      allowed = slugs;
      if (!allowed.length) return showForm("unconfigured");
      const remembered = loadStore().session;
      if (allowed.includes(remembered)) cfg.session = remembered;
      else if (allowed.length === 1) cfg.session = allowed[0];
    }
    if (!cfg.name || !cfg.session) return showForm("setup");
    primed = false;
    let core;
    try {
      core = await loadCore();
    } catch (err) {
      if (gen !== generation) return;
      subEl.textContent = "Mất kết nối";
      addLocalNote(`Không tải được chat-core.js từ ${baseUrl}.`, true);
      return;
    }
    if (gen !== generation) return;
    const c = core.createChatClient({ baseUrl, session: cfg.session, name: cfg.name, token: cfg.widgetId });
    client = c;
    const box = core.createOutbox(c, {
      name: cfg.name,
      onFailed: (item, err) => {
        if (err && err.status === 401) return handleUnauthorized();
        if (err && (err.status === 403 || err.status === 404)) return void handleDeleted();
        failPending(box, item, `Không gửi được${err && err.message ? ` (${err.message})` : ""}.`);
      },
      onCancelled: (item) => failPending(box, item, "Đã hủy."),
    });
    outbox = box;
    let primeTimer = 0;
    /** @type {Set<string> | null} ids shown before the last `reset` */
    let knownBeforeReset = null;
    const prime = () => {
      if (primed || primeTimer) return;
      primeTimer = window.setTimeout(() => {
        primeTimer = 0;
        if (gen !== generation) return;
        primed = true;
        knownBeforeReset = null;
      }, 0);
    };
    c.on("message", (m) => {
      if (gen !== generation) return;
      // After a reset, messages missed during the gap still count as unread.
      if (!primed && knownBeforeReset && m.id && !knownBeforeReset.has(m.id) && !(m.kind === "user" && m.author === cfg.name) && m.kind !== "tool" && !(m.kind === "agent" && !m.text.trim())) setUnread(true);
      onMessage(m);
    });
    // Server contract: `reset` means the client missed events; a full snapshot follows. Drop the list and re-render.
    // Harmless with a chat-core that never emits it.
    c.on("reset", () => {
      if (gen !== generation) return;
      knownBeforeReset = new Set(nodes.keys());
      primed = false;
      if (primeTimer) clearTimeout(primeTimer);
      primeTimer = 0;
      nodes.clear();
      list.replaceChildren(liveSlot, pendingBox);
    });
    c.on("live", (l) => {
      if (gen !== generation) return;
      onLive(l);
      prime();
    });
    c.on("presence", (p) => {
      if (gen !== generation) return;
      const n = p && Array.isArray(p.online) ? p.online.length : 0;
      subEl.textContent = `${n} người online`;
      prime();
    });
    c.on("status", (s) => {
      if (gen !== generation) return;
      if (s.status === "open") {
        banner.classList.remove("show");
        // Fallback for servers that send no live/presence in the snapshot.
        window.setTimeout(() => gen === generation && (primed = true), 1500);
      } else if (s.status === "reconnecting") {
        banner.textContent = "Mất kết nối, đang thử lại...";
        banner.classList.add("show");
        subEl.textContent = "Đang kết nối lại...";
      }
    });
    c.on("deleted", () => {
      if (gen !== generation) return;
      void handleDeleted();
    });
    c.on("error", (err) => {
      if (gen !== generation) return;
      if (err && err.status === 401) handleUnauthorized();
      else if (err && err.status === 403) handleForbidden();
    });
    try {
      await c.join();
    } catch (err) {
      if (gen !== generation) return;
      if (err && err.status === 401) return handleUnauthorized();
      if (err && err.status === 403) return handleForbidden();
      if (err && err.status === 404) return void handleDeleted();
      subEl.textContent = "Mất kết nối";
      addLocalNote(`Không vào được phòng: ${err && err.message ? err.message : err}`, true);
    }
  }

  /** 401: the widget id is unknown (never configured, or deleted). Stop for good. */
  function handleUnauthorized() {
    showForm("unconfigured");
  }

  /** The session was deleted, or taken from this id: forget it. With other sessions left, offer the choice again; otherwise only say so. */
  async function handleDeleted() {
    stopClient();
    cfg.session = "";
    saveStore({ session: "" });
    // Such a page is tied to its session: offer nothing else.
    if (pageFixed) return showForm("gone");
    offerAfterDelete(generation);
  }

  async function offerAfterDelete(gen) {
    let slugs;
    try {
      slugs = await loadAllowed();
    } catch (err) {
      if (gen !== generation) return;
      if (err && err.status === 401) return handleUnauthorized();
      // Not "no sessions left": say the connection failed and try again shortly.
      clearChat();
      subEl.textContent = "Mất kết nối";
      addLocalNote(`Không lấy được danh sách phòng: ${err && err.message ? err.message : err}`, true);
      window.setTimeout(() => {
        if (gen === generation) void offerAfterDelete(gen);
      }, 5000);
      return;
    }
    if (gen !== generation) return;
    allowed = slugs;
    if (!allowed.length) return showForm("gone");
    showForm("setup", "Phòng này đã bị xóa hoặc không còn dành cho bạn.");
  }

  /**
   * 403 on the first join: the remembered or fixed session is not one of this widget's. Forget it and choose again.
   * Not for a room the person was already in: `handleDeleted` says that it is gone before they enter another.
   */
  function handleForbidden() {
    cfg.session = "";
    saveStore({ session: "" });
    start();
  }

  function submit(ev) {
    ev.preventDefault();
    const text = input.value;
    if (!text.trim() || !outbox) return;
    input.value = "";
    sendText(text);
    if (isOpen) input.focus();
  }

  /* ---------------------------------------------------------------- */
  /* Open/close + page API                                            */
  /* ---------------------------------------------------------------- */

  function open() {
    isOpen = true;
    root.classList.add("open");
    fab.setAttribute("aria-expanded", "true");
    setUnread(false);
    scrollToBottom(true);
    if (!chatView.hidden) input.focus();
  }
  function close() {
    isOpen = false;
    root.classList.remove("open");
    fab.setAttribute("aria-expanded", "false");
  }

  fab.addEventListener("click", () => (isOpen ? close() : open()));
  closeBtn.addEventListener("click", close);
  compose.addEventListener("submit", submit);
  stopBtn.addEventListener("click", async () => {
    const c = client;
    if (!c) return;
    stopBtn.disabled = true;
    try {
      await c.abort();
    } catch (err) {
      if (c !== client) return;
      if (err && err.status === 401) return handleUnauthorized();
      if (err && (err.status === 403 || err.status === 404)) return void handleDeleted();
      addLocalNote(`Không dừng được: ${err && err.message ? err.message : err}`, true);
    } finally {
      stopBtn.disabled = false;
    }
  });
  panel.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") close();
  });
  // Keep the host page's key handlers (shortcuts) from reacting to typing in the widget.
  for (const type of ["keydown", "keyup", "keypress"]) shadow.addEventListener(type, (ev) => ev.stopPropagation());

  window.PiChat = {
    __loaded: true,
    open,
    close,
    /** @param {string} name */
    setName(name) {
      const n = String(name ?? "").trim();
      if (!NAME_RE.test(n)) throw new Error("PiChat.setName: name must be 1-40 characters, without [ ] or line breaks");
      if (n === cfg.name) return;
      cfg.name = n;
      saveStore({ name: n });
      start();
    },
    /** @param {string} slug */
    setSession(slug) {
      const s = String(slug ?? "").trim();
      if (!SLUG_RE.test(s)) throw new Error("PiChat.setSession: session must match /^[a-zA-Z0-9_-]{1,64}$/");
      if (s === cfg.session) return;
      cfg.session = s;
      saveStore({ session: s });
      start();
    },
  };

  function mount() {
    (document.body || document.documentElement).append(host);
    start();
  }
  if (document.body) mount();
  else document.addEventListener("DOMContentLoaded", mount, { once: true });
})();
