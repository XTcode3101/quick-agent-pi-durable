"use strict";
(() => {
  const TOKEN_KEY = "pichat:dashboard-token";
  const view = document.getElementById("view");
  const tokenBtn = document.getElementById("token-btn");

  // ---------- helpers ----------
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (k === "value" || k === "checked" || k === "disabled") el[k] = v;
      else el.setAttribute(k, v === true ? "" : v);
    }
    for (const kid of kids.flat()) {
      if (kid === null || kid === undefined || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }

  let toastTimer;
  function toast(msg) {
    const t = document.getElementById("toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove("show"), 2200);
  }

  class ApiError extends Error {
    constructor(status, message) { super(message); this.status = status; }
  }
  const refused = (status) => status === 401 || status === 403;
  const refusal = (status) => new ApiError(status, status === 403 ? "Token này không có quyền dashboard" : "Chưa xác thực (sai hoặc thiếu token)");

  // ---------- login ----------
  // One login (a promise of the checked token) shared by every request. A failed one stays until the next tab or
  // "Đổi token" click, so a late answer does not open another prompt.
  let login = null;
  let loginFailed = false;
  function signIn() {
    loginFailed = false;
    login = storedToken().then((token) => token || askToken());
    login.catch(() => { loginFailed = true; });
    return login;
  }

  // Only the dashboard token opens this route; /api/sessions would also answer a chat id.
  async function checkToken(token) {
    const res = await fetch("/api/tools", { headers: { Authorization: "Bearer " + token } });
    if (refused(res.status)) throw refusal(res.status);
    if (!res.ok) throw new ApiError(res.status, "HTTP " + res.status);
  }

  async function storedToken() {
    const token = localStorage.getItem(TOKEN_KEY);
    if (!token) return null;
    try { await checkToken(token); return token; }
    catch (e) {
      if (!refused(e.status)) throw e;
      localStorage.removeItem(TOKEN_KEY);
      return null;
    }
  }

  /** Ask for a token and keep it once it is checked. */
  async function askToken() {
    const token = (window.prompt("Nhập mật khẩu dashboard (DASHBOARD_TOKEN)") || "").trim();
    if (!token) throw Object.assign(refusal(401), { cancelled: true });
    await checkToken(token);
    localStorage.setItem(TOKEN_KEY, token);
    // The open chat box still holds the old token. Never settle: callers must not retry while the page unloads.
    if (boxToken && boxToken !== token) { location.reload(); return new Promise(() => {}); }
    return token;
  }

  async function api(method, path, body, retried) {
    const used = login || signIn();
    const headers = { Authorization: "Bearer " + (await used) };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    if (refused(res.status)) {
      if (retried) throw refusal(res.status);
      if (login === used) signIn(); // otherwise another request has already started a new login
      return api(method, path, body, true);
    }
    let data = null;
    const text = await res.text();
    if (text) { try { data = JSON.parse(text); } catch { data = text; } }
    if (!res.ok) {
      const msg = data && typeof data === "object" && data.error ? data.error : "HTTP " + res.status;
      throw new ApiError(res.status, msg);
    }
    return data;
  }

  // Chat box: added once, after the login. Joining never creates a session, so its session is created first.
  let boxToken = ""; // the token the mounted box holds
  let mounting = null;
  async function mountChat() {
    try {
      await api("POST", "/api/sessions", { slug: "dashboard" });
      boxToken = await login;
      const s = document.createElement("script");
      s.src = "/widget.js";
      s.dataset.widgetId = boxToken;
      s.dataset.session = "dashboard";
      s.dataset.name = "admin";
      s.dataset.title = "Chat thử";
      document.body.append(s);
    } catch (e) {
      mounting = null; // the next tab tries again
      toast("Không mở được khung chat thử: " + e.message);
    }
  }

  const enc = encodeURIComponent;
  const errBox = () => h("div", { class: "error" });
  function showErr(box, e) { box.textContent = e && e.message ? e.message : String(e); }
  const field = (label, input) => h("div", {}, h("label", {}, label), input);

  // Strict contract check: response must be an array and each item must carry the required fields.
  function arr(data, what, fields) {
    if (!Array.isArray(data)) throw new Error(`${what}: server trả về dữ liệu không phải mảng`);
    data.forEach((it, i) => {
      if (!it || typeof it !== "object") throw new Error(`${what}[${i}]: phần tử không hợp lệ`);
      for (const f of fields) {
        if (it[f] === undefined || it[f] === null) throw new Error(`${what}[${i}]: thiếu trường "${f}"`);
      }
    });
    return data;
  }

  function badge(text, kind) { return h("span", { class: "badge" + (kind ? " " + kind : "") }, text); }

  // ---------- Sessions ----------
  async function renderSessions(root) {
    const slugInput = h("input", { placeholder: "Tên session (chữ không dấu, số, - và _), vd: ho-tro" });
    const err = errBox();
    const create = async (ev) => {
      ev.preventDefault();
      err.textContent = "";
      const slug = slugInput.value.trim();
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(slug)) { err.textContent = "Tên session chỉ gồm chữ không dấu, số, - và _, tối đa 64 ký tự."; return; }
      try {
        const made = await api("POST", "/api/sessions", { slug });
        toast(made.created ? 'Đã tạo session "' + slug + '"' : 'Session "' + slug + '" đã có sẵn');
        slugInput.value = "";
        load();
      } catch (e) { showErr(err, e); }
    };
    const box = h("div", {}, "Đang tải...");
    root.append(h("h2", {}, "Sessions"),
      h("form", { onsubmit: create }, field("Tạo session mới", slugInput), err, h("div", { class: "row" }, h("button", { type: "submit" }, "Tạo session"))),
      h("h2", {}, "Các session"), box);
    async function load() {
    try {
      const items = arr(await api("GET", "/api/sessions"), "GET /api/sessions", ["slug", "conversationId"]);
      box.replaceChildren();
      if (!items.length) box.append(h("p", { class: "empty" }, "Chưa có session nào."));
      for (const it of items) {
        const slug = it.slug;
        box.append(h("div", { class: "item" },
          h("div", { class: "meta" }, h("div", { class: "name" }, slug),
            h("div", { class: "sub" }, "conversation: " + it.conversationId)),
          h("div", { class: "actions" },
            h("a", { class: "btn", href: "/chat?session=" + enc(slug), target: "_blank" }, "Mở chat"),
            h("button", { class: "danger", onclick: async () => {
              if (!confirm('Xóa session "' + slug + '"? Mọi người trong phòng sẽ bị ngắt và các lời nhắc của phòng bị hủy. ' +
                "Nội dung chat vẫn còn trong file data/session.sqlite cho đến khi bạn tắt server và chạy npm run purge-chats.")) return;
              try { await api("DELETE", "/api/sessions/" + enc(slug)); toast('Đã xóa session "' + slug + '"'); } catch (e) { toast(e.message); }
              load();
            } }, "Xóa"))));
      }
    } catch (e) { box.replaceChildren(); const b = errBox(); showErr(b, e); box.append(b); }
    }
    await load();
  }

  // ---------- Chat ids (called widgets in the API) ----------
  async function renderWidget(root) {
    root.append(h("h2", {}, "Chat & Widget"),
      h("p", { class: "hint" }, "Link chat và mã nhúng của cùng một mã chat cho quyền như nhau: ai có một trong hai đều chat được trong các session đã chọn, và chỉ trong đó."));
    const list = h("div", {}, "Đang tải...");

    // Look of the embed code; only used when copying.
    const title = h("input", { value: "Trợ lý AI" });
    const name = h("input", { placeholder: "Tên hiển thị mặc định (tùy chọn)" });
    const color = h("input", { type: "color", value: "#2563eb" });
    const position = h("select", {},
      h("option", { value: "right" }, "Dưới phải"), h("option", { value: "left" }, "Dưới trái"));
    const esc = (v) => String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
    function snippet(w) {
      const attrs = [["data-widget-id", w.id], ["data-name", name.value.trim()], ["data-title", title.value.trim()],
        ["data-position", position.value], ["data-color", color.value]];
      return `<script src="${location.origin}/widget.js" ` +
        attrs.filter(([, v]) => v).map(([k, v]) => `${k}="${esc(v)}"`).join(" ") + " defer></" + "script>";
    }
    async function copyText(text, what) {
      try { await navigator.clipboard.writeText(text); toast("Đã chép " + what); }
      catch { window.prompt("Hãy nhấn Ctrl+C để chép " + what, text); }
    }
    const chatLink = (w) => location.origin + "/chat?id=" + enc(w.id);
    const checks = (slugs, checked) => h("div", { class: "checks" }, slugs.map((slug) =>
      h("label", { class: "inline" }, h("input", { type: "checkbox", value: slug, checked: checked.includes(slug) }), slug)));
    const picked = (box) => [...box.querySelectorAll("input")].filter((i) => i.checked).map((i) => i.value);

    const sessionSlugs = async () => arr(await api("GET", "/api/sessions"), "GET /api/sessions", ["slug"]).map((s) => s.slug);
    /** The ticked sessions that still exist: the server would create the others again. Says which are gone. */
    async function pickedNow(box) {
      const slugs = await sessionSlugs();
      const gone = picked(box).filter((s) => !slugs.includes(s));
      return { chosen: picked(box).filter((s) => slugs.includes(s)), note: gone.length ? ". Đã bỏ session không còn nữa: " + gone.join(", ") : "" };
    }
    // Chat id -> its checkboxes and what was saved then, so a reload of the list keeps ticks that are not saved yet.
    const rows = new Map();

    async function load() {
      try {
        const [items, slugs] = await Promise.all([
          api("GET", "/api/widgets").then((d) => arr(d, "GET /api/widgets", ["id", "name", "sessions"])),
          sessionSlugs(),
        ]);
        boxes.replaceChildren(slugs.length ? checks(slugs, picked(boxes)) : h("p", { class: "empty" }, "Chưa có session nào, hãy nhập session mới bên dưới."));
        list.replaceChildren();
        if (!items.length) list.append(h("p", { class: "empty" }, "Chưa có mã chat nào."));
        for (const w of items) {
          const old = rows.get(w.id);
          const edited = old && picked(old.box).join() !== old.saved;
          const mine = checks(slugs, edited ? picked(old.box) : w.sessions);
          rows.set(w.id, { box: mine, saved: slugs.filter((s) => w.sessions.includes(s)).join() });
          const save = async () => {
            try {
              const { chosen, note } = await pickedNow(mine);
              if (!chosen.length) return toast("Hãy chọn ít nhất một session" + note);
              await api("PUT", "/api/widgets/" + enc(w.id), { sessions: chosen });
              toast("Đã lưu " + w.name + note);
              load();
            } catch (e) { toast(e.message); }
          };
          list.append(h("div", { class: "item stack" },
            h("div", { class: "meta" }, h("div", { class: "name" }, w.name),
              h("a", { class: "sub", href: chatLink(w), target: "_blank" }, chatLink(w)), mine),
            h("div", { class: "actions" },
              h("button", { onclick: save }, "Lưu"),
              h("button", { class: "ghost", onclick: () => copyText(chatLink(w), "link chat") }, "Chép link chat"),
              h("button", { class: "ghost", onclick: () => copyText(snippet(w), "mã nhúng") }, "Chép mã nhúng"),
              h("a", { class: "btn ghost", href: "/widget-demo?widget=" + enc(w.id), target: "_blank" }, "Mở widget demo"),
              h("button", { class: "danger", onclick: async () => {
                if (!confirm("Xóa mã chat " + w.name + "? Link chat và mã nhúng của nó sẽ ngừng hoạt động ngay.")) return;
                try { await api("DELETE", "/api/widgets/" + enc(w.id)); load(); } catch (e) { toast(e.message); }
              } }, "Xóa"))));
        }
      } catch (e) { list.replaceChildren(); const b = errBox(); showErr(b, e); list.append(b); }
    }

    // Create form: tick existing sessions and/or type new slugs (comma or space separated).
    const wname = h("input", { placeholder: "vd: Website bán cà phê" });
    const boxes = h("div", {});
    const extra = h("input", { placeholder: "Session mới (cách nhau bằng dấu phẩy), vd: khach-hang, ho-tro" });
    const createErr = errBox();
    const create = h("button", { onclick: async () => {
      createErr.textContent = "";
      const typed = extra.value.split(/[\s,]+/).filter(Boolean);
      if (!wname.value.trim()) { createErr.textContent = "Cần nhập tên."; return; }
      try {
        const { chosen, note } = await pickedNow(boxes);
        const sessions = [...chosen, ...typed];
        if (!sessions.length) { createErr.textContent = "Hãy chọn ít nhất một session" + note + "."; return; }
        await api("POST", "/api/widgets", { name: wname.value.trim(), sessions });
        toast("Đã tạo mã chat" + note);
        wname.value = extra.value = "";
        boxes.replaceChildren();
        load();
      } catch (e) { showErr(createErr, e); }
    } }, "Tạo mã chat");

    root.append(h("h2", {}, "Tạo mã chat"), field("Tên", wname), field("Các session cho phép", boxes),
      field("Thêm session mới", extra), createErr, h("div", { class: "row" }, create),
      h("h2", {}, "Giao diện của mã nhúng"), field("Tiêu đề", title), field("Tên người dùng mặc định", name),
      field("Màu chủ đạo", color), field("Vị trí", position),
      h("h2", {}, "Các mã chat"), list);
    load();
  }

  // ---------- AGENTS.md ----------
  async function renderAgents(root) {
    root.append(h("h2", {}, "AGENTS.md"), h("p", { class: "hint" }, "Chỉ dẫn chung cho agent, áp dụng cho mọi hội thoại."));
    const ta = h("textarea", { class: "code", disabled: true });
    const err = errBox();
    root.append(ta, err, h("div", { class: "row" }, h("button", { onclick: async () => {
      err.textContent = "";
      try { await api("PUT", "/api/agents-md", { body: ta.value }); toast("Đã lưu AGENTS.md"); } catch (e) { showErr(err, e); }
    } }, "Lưu")));
    try {
      const d = await api("GET", "/api/agents-md");
      if (!d || typeof d.body !== "string") throw new Error('GET /api/agents-md: thiếu trường "body"');
      ta.value = d.body; ta.disabled = false;
    }
    catch (e) { showErr(err, e); }
  }

  // ---------- Skills ----------
  async function renderSkills(root) {
    root.append(h("h2", {}, "Skills"));
    const list = h("div", {}, "Đang tải...");
    const err = errBox();
    const warn = h("p", { class: "hint" });
    root.append(warn, list);

    async function load() {
      try {
        const items = arr(await api("GET", "/api/skills"), "GET /api/skills", ["name", "description", "enabled", "markdown"]);
        list.replaceChildren();
        // Duplicate env keys across enabled skills: the skill with the later name wins.
        const owners = {};
        for (const s of items) if (s.enabled) for (const k of Object.keys(s.env || {})) (owners[k] = owners[k] || []).push(s.name);
        const dups = Object.entries(owners).filter(([, v]) => v.length > 1);
        warn.textContent = dups.length
          ? "Cảnh báo: biến env trùng giữa các skill đang bật (skill có tên đứng sau sẽ ghi đè): " +
            dups.map(([k, v]) => k + " (" + v.join(", ") + ")").join("; ")
          : "";
        if (!items.length) list.append(h("p", { class: "empty" }, "Chưa có skill nào."));
        for (const s of items) {
          const enabled = s.enabled;
          list.append(h("div", { class: "item" },
            h("div", { class: "meta" }, h("div", { class: "name" }, s.name, badge(enabled ? "bật" : "tắt", enabled ? "ok" : "")),
              h("div", { class: "sub" }, s.description),
              Object.keys(s.env || {}).length ? h("div", { class: "sub" }, "env: " + Object.keys(s.env).join(", ")) : null),
            h("div", { class: "actions" },
              h("button", { class: "ghost", onclick: () => { md.value = s.markdown; envBox.value = Object.entries(s.env || {}).map(([k, v]) => k + "=" + v).join("\n"); md.scrollIntoView(); } }, "Sửa"),
              h("button", { class: "ghost", onclick: async () => {
                try { await api("PUT", "/api/skills/" + enc(s.name), { markdown: s.markdown, enabled: !enabled, env: s.env || {} }); load(); }
                catch (e) { toast(e.message); }
              } }, enabled ? "Tắt" : "Bật"),
              h("button", { class: "danger", onclick: async () => {
                if (!confirm("Xóa skill " + s.name + "?")) return;
                try { await api("DELETE", "/api/skills/" + enc(s.name)); load(); } catch (e) { toast(e.message); }
              } }, "Xóa"))));
        }
      } catch (e) { list.replaceChildren(); const b = errBox(); showErr(b, e); list.append(b); }
    }

    const md = h("textarea", { class: "code", placeholder: "---\nname: my-skill\ndescription: Khi nào nên dùng skill này\n---\n\nNội dung hướng dẫn..." });
    const envBox = h("textarea", { class: "code", placeholder: "API_KEY=giá-trị\nKEY_KHAC=giá-trị" });
    const file = h("input", { type: "file", accept: ".md,text/markdown,text/plain", onchange: async () => {
      const f = file.files[0]; if (f) md.value = await f.text(); file.value = "";
    } });
    const enabled = h("input", { type: "checkbox", checked: true });
    function nameFromMd() { const m = /^---[\s\S]*?^name:\s*["']?([^\s"']+)/m.exec(md.value); return m ? m[1] : ""; }
    const save = h("button", { onclick: async () => {
      err.textContent = "";
      const name = nameFromMd();
      if (!name) { err.textContent = "Không tìm thấy `name:` trong frontmatter."; return; }
      const env = {};
      for (const line of envBox.value.split("\n")) {
        const l = line.trim();
        if (!l) continue;
        const i = l.indexOf("=");
        if (i < 1) { err.textContent = "Dòng env phải có dạng KEY=VALUE: " + l.split("=")[0]; return; }
        env[l.slice(0, i).trim()] = l.slice(i + 1);
      }
      try { await api("PUT", "/api/skills/" + enc(name), { markdown: md.value, enabled: enabled.checked, env }); toast("Đã lưu skill " + name); load(); }
      catch (e) { showErr(err, e); }
    } }, "Lưu skill");
    root.append(h("div", { class: "card" }, h("h2", {}, "Thêm / sửa skill"),
      h("p", { class: "hint" }, "Dán nguyên nội dung SKILL.md (có frontmatter name, description) hoặc nạp từ file .md."),
      file, field("SKILL.md", md),
      field("Biến môi trường (mỗi dòng KEY=VALUE, bash của agent đọc được khi skill bật)", envBox), err,
      h("div", { class: "row" }, h("label", { class: "inline" }, enabled, "Bật"), save)));
    load();
  }

  // ---------- MCP ----------
  const lines = (s) => s.split("\n").map((l) => l.trim()).filter(Boolean);
  function parseKV(s, seps) {
    const o = {};
    for (const l of lines(s)) {
      let i = -1;
      for (const sep of seps) { const j = l.indexOf(sep); if (j > 0 && (i < 0 || j < i)) i = j; }
      if (i < 0) continue;
      o[l.slice(0, i).trim()] = l.slice(i + 1).trim();
    }
    return o;
  }
  const fmtKV = (o, sep) => Object.entries(o || {}).map(([k, v]) => k + sep + v).join("\n");

  async function renderMcp(root) {
    root.append(h("h2", {}, "MCP servers"));
    const list = h("div", {}, "Đang tải...");
    root.append(list);

    async function load() {
      try {
        const items = arr(await api("GET", "/api/mcp"), "GET /api/mcp", ["name", "transport", "enabled", "status"]);
        list.replaceChildren();
        if (!items.length) list.append(h("p", { class: "empty" }, "Chưa có MCP server nào."));
        for (const s of items) {
          if (s.transport !== "stdio" && s.transport !== "http") throw new Error(`GET /api/mcp: transport không hợp lệ "${s.transport}" (server ${s.name})`);
          const st = s.status;
          if (typeof st.state !== "string" || !Array.isArray(st.tools)) throw new Error(`GET /api/mcp: status của "${s.name}" thiếu state/tools`);
          const state = st.state;
          const tools = st.tools;
          const kind = state === "connected" ? "ok" : /error|fail/.test(state) ? "bad" : "";
          const target = s.transport === "stdio" ? [s.command, ...(s.args || [])].filter(Boolean).join(" ") : s.url;
          list.append(h("div", { class: "item" },
            h("div", { class: "meta" },
              h("div", { class: "name" }, s.name, badge(state, kind), s.enabled ? null : badge("tắt")),
              h("div", { class: "sub" }, s.transport + " " + (target || "")),
              st.error ? h("div", { class: "error" }, String(st.error)) : null,
              tools.length ? h("div", { class: "sub" }, "Tools: " + tools.join(", ")) : null),
            h("div", { class: "actions" },
              h("button", { class: "ghost", onclick: () => fill(s) }, "Sửa"),
              h("button", { class: "danger", onclick: async () => {
                if (!confirm("Xóa MCP server " + s.name + "?")) return;
                try { await api("DELETE", "/api/mcp/" + enc(s.name)); load(); } catch (e) { toast(e.message); }
              } }, "Xóa"))));
        }
      } catch (e) { list.replaceChildren(); const b = errBox(); showErr(b, e); list.append(b); }
    }

    const name = h("input", { placeholder: "vd: everything" });
    const transport = h("select", {}, h("option", { value: "stdio" }, "stdio"), h("option", { value: "http" }, "http"));
    const command = h("input", { placeholder: "npx" });
    const args = h("textarea", { class: "code", placeholder: "-y\n@modelcontextprotocol/server-everything" });
    const env = h("textarea", { class: "code", placeholder: "KEY=VALUE" });
    const url = h("input", { placeholder: "https://host/mcp" });
    const headers = h("textarea", { class: "code", placeholder: "Authorization: Bearer ..." });
    for (const t of [args, env, headers]) t.style.minHeight = "70px";
    const enabled = h("input", { type: "checkbox", checked: true });
    const err = errBox();
    const stdioBox = h("div", {}, field("Command", command), field("Args (mỗi dòng một tham số)", args), field("Env (mỗi dòng KEY=VALUE)", env));
    const httpBox = h("div", {}, field("URL", url), field("Headers (mỗi dòng Tên: giá trị)", headers));
    function sync() { const s = transport.value === "stdio"; stdioBox.hidden = !s; httpBox.hidden = s; }
    transport.addEventListener("change", sync);
    function fill(s) {
      name.value = s.name; transport.value = s.transport;
      command.value = s.command || ""; args.value = (s.args || []).join("\n"); env.value = fmtKV(s.env, "=");
      url.value = s.url || ""; headers.value = fmtKV(s.headers, ": "); enabled.checked = s.enabled; sync();
      name.scrollIntoView();
    }
    root.append(h("div", { class: "card" }, h("h2", {}, "Thêm / sửa MCP server"),
      field("Name", name), field("Transport", transport), stdioBox, httpBox, err,
      h("div", { class: "row" }, h("label", { class: "inline" }, enabled, "Bật"),
        h("button", { onclick: async () => {
          err.textContent = "";
          const n = name.value.trim();
          if (!n) { err.textContent = "Cần nhập name."; return; }
          const body = { transport: transport.value, enabled: enabled.checked };
          if (transport.value === "stdio") {
            body.command = command.value.trim();
            if (!body.command) { err.textContent = "Transport stdio cần nhập Command."; return; }
            body.args = lines(args.value); body.env = parseKV(env.value, ["="]);
          } else if (transport.value === "http") {
            body.url = url.value.trim();
            if (!body.url) { err.textContent = "Transport http cần nhập URL."; return; }
            body.headers = parseKV(headers.value, [":", "="]);
          } else { err.textContent = "Transport không hợp lệ."; return; }
          try { await api("PUT", "/api/mcp/" + enc(n), body); toast("Đã lưu MCP " + n); load(); } catch (e) { showErr(err, e); }
        } }, "Lưu"))));
    sync();
    load();
  }

  // ---------- Hooks ----------
  async function renderHooks(root) {
    root.append(h("h2", {}, "Hooks"));
    const list = h("div", {}, "Đang tải...");
    root.append(list);
    const name = h("input", { placeholder: "tên-hook (a-z, 0-9, dấu gạch ngang)" });
    const tpl = h("select", {}, h("option", { value: "" }, "-- Chọn mẫu --"));
    const templates = {};
    const src = h("textarea", { class: "code", spellcheck: "false", placeholder: "// Code hook (TypeScript)" });
    const enabled = h("input", { type: "checkbox", checked: true });
    const err = errBox();

    src.addEventListener("keydown", (e) => {
      if (e.key !== "Tab" || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault();
      const { selectionStart: a, selectionEnd: b, value } = src;
      src.value = value.slice(0, a) + "  " + value.slice(b);
      src.selectionStart = src.selectionEnd = a + 2;
    });

    api("GET", "/api/hooks/templates").then((d) => {
      for (const t of arr(d, "GET /api/hooks/templates", ["id", "title", "source"])) {
        templates[t.id] = t.source;
        tpl.append(h("option", { value: t.id }, t.title));
      }
    }).catch((e) => showErr(err, e));
    tpl.addEventListener("change", () => {
      if (!tpl.value) return;
      src.value = templates[tpl.value];
      if (!name.value.trim()) name.value = tpl.value;
    });

    async function load() {
      try {
        const items = arr(await api("GET", "/api/hooks"), "GET /api/hooks", ["name", "source", "enabled"]);
        list.replaceChildren();
        if (!items.length) list.append(h("p", { class: "empty" }, "Chưa có hook nào."));
        for (const x of items) {
          const on = x.enabled;
          list.append(h("div", { class: "item" },
            h("div", { class: "meta" }, h("div", { class: "name" }, x.name, badge(on ? "bật" : "tắt", on ? "ok" : ""))),
            h("div", { class: "actions" },
              h("button", { class: "ghost", onclick: () => { name.value = x.name; src.value = x.source; enabled.checked = on; err.textContent = ""; name.scrollIntoView(); } }, "Sửa"),
              h("button", { class: "ghost", onclick: async () => {
                try { await api("PUT", "/api/hooks/" + enc(x.name), { source: x.source, enabled: !on }); load(); }
                catch (e) { toast(e.message); }
              } }, on ? "Tắt" : "Bật"),
              h("button", { class: "danger", onclick: async () => {
                if (!confirm("Xóa hook " + x.name + "?")) return;
                try { await api("DELETE", "/api/hooks/" + enc(x.name)); load(); } catch (e) { toast(e.message); }
              } }, "Xóa"))));
        }
      } catch (e) { list.replaceChildren(); const b = errBox(); showErr(b, e); list.append(b); }
    }

    root.append(h("div", { class: "card" }, h("h2", {}, "Soạn hook"),
      field("Tên", name), field("Mẫu", tpl), field("Code", src), err,
      h("div", { class: "row" }, h("label", { class: "inline" }, enabled, "Bật"),
        h("button", { onclick: async () => {
          err.textContent = "";
          const n = name.value.trim();
          if (!n) { err.textContent = "Cần nhập tên hook."; return; }
          try { await api("PUT", "/api/hooks/" + enc(n), { source: src.value, enabled: enabled.checked }); toast("Đã lưu hook " + n); load(); }
          catch (e) { showErr(err, e); }
        } }, "Lưu"))));
    load();
  }

  // ---------- Tools ----------
  const CODING_TOOL_INFO = [
    ["read", "Đọc nội dung file trong thư mục làm việc (kể cả skill)."],
    ["write", "Tạo file mới hoặc ghi đè file."],
    ["edit", "Sửa một đoạn trong file có sẵn."],
    ["bash", "Chạy lệnh shell trên máy chủ."],
  ];
  async function renderTools(root) {
    root.append(h("h2", {}, "Tools"));
    const box = h("div", {}, "Đang tải...");
    root.append(box);
    try {
      const d = await api("GET", "/api/tools");
      if (!d || !Array.isArray(d.enabled)) throw new Error("GET /api/tools: thiếu mảng enabled");
      const boxes = {};
      const warnRead = h("p", { class: "error" }, "Tắt read thì agent không đọc được nội dung skill.");
      const warnBash = h("p", { class: "error" }, "Ai chat được với agent đều có thể yêu cầu chạy lệnh trên máy chủ.");
      const sync = () => { warnRead.hidden = boxes.read.checked; warnBash.hidden = !boxes.bash.checked; };
      const rows = CODING_TOOL_INFO.map(([name, desc]) => {
        boxes[name] = h("input", { type: "checkbox", checked: d.enabled.includes(name), onchange: sync });
        return h("div", { class: "item" }, h("div", { class: "meta" },
          h("label", { class: "inline name" }, boxes[name], " " + name), h("div", { class: "sub" }, desc)));
      });
      sync();
      box.replaceChildren(...rows, warnRead, warnBash, h("button", { onclick: async () => {
        try {
          await api("PUT", "/api/tools", { enabled: CODING_TOOL_INFO.map(([n]) => n).filter((n) => boxes[n].checked) });
          toast("Đã lưu tools");
        } catch (e) { toast(e.message); }
      } }, "Lưu"));
    } catch (e) { box.replaceChildren(); const b = errBox(); showErr(b, e); box.append(b); }
  }

  // ---------- Reminders ----------
  async function renderReminders(root) {
    root.append(h("h2", {}, "Reminders"));
    const box = h("div", {}, "Đang tải...");
    root.append(box);
    async function load() {
      try {
        const items = arr(await api("GET", "/api/reminders"), "GET /api/reminders", ["id", "conversationId", "message", "at", "status"]);
        box.replaceChildren();
        if (!items.length) box.append(h("p", { class: "empty" }, "Không có nhắc việc nào đang chờ."));
        for (const r of items) {
          if (typeof r.at !== "number") throw new Error(`GET /api/reminders: "at" của ${r.id} không phải epoch ms`);
          box.append(h("div", { class: "item" },
            h("div", { class: "meta" }, h("div", { class: "name" }, r.message, badge(r.status)),
              h("div", { class: "sub" }, "Giờ chạy: " + new Date(r.at).toLocaleString("vi-VN") + " · " + r.conversationId)),
            h("div", { class: "actions" }, h("button", { class: "danger", onclick: async () => {
              try { await api("DELETE", "/api/reminders/" + enc(r.id)); load(); } catch (e) { toast(e.message); }
            } }, "Hủy"))));
        }
      } catch (e) { box.replaceChildren(); const b = errBox(); showErr(b, e); box.append(b); }
    }
    load();
  }

  // ---------- Models ----------
  async function renderModels(root) {
    root.append(h("h2", {}, "Models"));
    const list = h("div", {}, "Đang tải...");
    root.append(list);

    async function load() {
      try {
        const items = arr(await api("GET", "/api/models"), "GET /api/models", ["name", "baseUrl", "modelId", "active", "hasKey"]);
        list.replaceChildren();
        if (!items.length) list.append(h("p", { class: "empty" }, "Chưa có model nào. Thêm một model bên dưới để agent trả lời."));
        for (const m of items) {
          list.append(h("div", { class: "item" },
            h("div", { class: "meta" },
              h("div", { class: "name" }, m.name, m.active ? badge("Đang dùng", "ok") : null),
              h("div", { class: "sub" }, m.modelId + " @ " + m.baseUrl),
              h("div", { class: "sub" }, "context " + (m.contextWindow || "mặc định") + " / max tokens " + (m.maxTokens || "mặc định") + (m.hasKey ? " / có key" : " / không key"))),
            h("div", { class: "actions" },
              m.active ? null : h("button", { onclick: async () => {
                try { await api("POST", "/api/models/" + enc(m.name) + "/activate"); load(); } catch (e) { toast(e.message); }
              } }, "Dùng"),
              h("button", { class: "ghost", onclick: () => fill(m) }, "Sửa"),
              h("button", { class: "danger", onclick: async () => {
                if (!confirm("Xóa model " + m.name + "?")) return;
                try {
                  const { activated } = await api("DELETE", "/api/models/" + enc(m.name));
                  toast('Đã xóa model "' + m.name + '".' + (activated ? ' Đang dùng model "' + activated + '".' : ""));
                  load();
                } catch (e) { toast(e.message); }
              } }, "Xóa"))));
        }
      } catch (e) { list.replaceChildren(); const b = errBox(); showErr(b, e); list.append(b); }
    }

    const name = h("input", { placeholder: "vd: gpt-4o-mini" });
    const baseUrl = h("input", { placeholder: "https://api.openai.com/v1" });
    const apiKey = h("input", { type: "password", autocomplete: "off", placeholder: "Để trống để giữ key cũ" });
    const modelId = h("input", { placeholder: "vd: gpt-4o-mini" });
    const contextWindow = h("input", { type: "number", min: "1", placeholder: "128000" });
    const maxTokens = h("input", { type: "number", min: "1", placeholder: "16000" });
    const err = errBox();
    function fill(m) {
      name.value = m.name; baseUrl.value = m.baseUrl; apiKey.value = ""; modelId.value = m.modelId;
      contextWindow.value = m.contextWindow || ""; maxTokens.value = m.maxTokens || "";
      name.scrollIntoView();
    }
    root.append(h("div", { class: "card" }, h("h2", {}, "Thêm / sửa model (OpenAI-compatible)"),
      field("Tên", name), field("Base URL", baseUrl), field("API key", apiKey), field("Model ID", modelId),
      field("Context window", contextWindow), field("Max tokens", maxTokens), err,
      h("div", { class: "row" },
        h("button", { onclick: async () => {
          err.textContent = "";
          const n = name.value.trim();
          if (!n) { err.textContent = "Cần nhập tên."; return; }
          // Checked here too: "." and ".." would change the address of the request.
          if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(n)) { err.textContent = "Tên model chỉ gồm chữ không dấu, số, dấu chấm, - và _, bắt đầu bằng chữ hoặc số, tối đa 64 ký tự."; return; }
          const body = { baseUrl: baseUrl.value.trim(), modelId: modelId.value.trim(), apiKey: apiKey.value };
          if (contextWindow.value) body.contextWindow = Number(contextWindow.value);
          if (maxTokens.value) body.maxTokens = Number(maxTokens.value);
          try {
            await api("PUT", "/api/models/" + enc(n), body);
            for (const i of [name, baseUrl, apiKey, modelId, contextWindow, maxTokens]) i.value = "";
            toast("Đã lưu model " + n); load();
          } catch (e) { showErr(err, e); }
        } }, "Lưu"))));
    load();
  }

  // ---------- tabs ----------
  const tabs = { sessions: renderSessions, widget: renderWidget, agents: renderAgents, skills: renderSkills,
    mcp: renderMcp, models: renderModels, hooks: renderHooks, tools: renderTools, reminders: renderReminders };

  let shown = 0;
  async function show(tab) {
    if (!tabs[tab]) tab = "sessions";
    for (const b of document.querySelectorAll("#tabs button")) b.classList.toggle("active", b.dataset.tab === tab);
    view.replaceChildren();
    if (location.hash !== "#" + tab) history.replaceState(null, "", "#" + tab);
    const turn = ++shown;
    if (loginFailed) login = null;
    try {
      await (login || signIn());
      await (mounting ??= mountChat());
    } catch (e) {
      if (turn === shown) { const b = errBox(); showErr(b, e); view.replaceChildren(b); }
      return;
    }
    if (turn === shown) tabs[tab](view); // not when another tab was chosen meanwhile
  }
  document.getElementById("tabs").addEventListener("click", (e) => {
    const t = e.target.closest("button[data-tab]");
    if (t) show(t.dataset.tab);
  });
  tokenBtn.addEventListener("click", async () => {
    try { login = Promise.resolve(await askToken()); loginFailed = false; show(location.hash.slice(1)); }
    catch (e) { if (!e.cancelled) toast(e.message); }
  });
  show(location.hash.slice(1));
})();
