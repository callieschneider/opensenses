// Command Palette renderer (live window + secondary-display Echo mirror).
const q = document.getElementById("q");
const list = document.getElementById("list");
const chatThread = document.getElementById("chatThread");
const answer = document.getElementById("answer");
const shot = document.getElementById("shot");
const foot = document.getElementById("foot");
const closeBtn = document.getElementById("closeBtn");
const qm = document.getElementById("qm");
const qmText = document.getElementById("qmText");

const MIRROR = new URLSearchParams(location.search).get("mirror") === "1";

const KIND = {
  sense: "Senses",
  app: "App",
  folder: "Folder",
  pane: "Settings",
  action: "macOS",
  calc: "Calc",
  url: "Link",
  file: "File",
  clip: "Clip",
  copy: "Copy",
  "copy-image": "Snip",
  sh: "Shell",
  term: "Term",
  fill: "Slash",
  ai: "AI",
};

let items = [];
let sel = -1;
let navigatingList = false;
let lastMouseX = -1;
let lastMouseY = -1;
let mode = "search";
let image = null;
let lastAnswer = null;
let lastAnswerText = "";
let pinnedChat = false;
let chatMessages = [];
let turnCounter = 0;
let seq = 0;
let timer = null;
let copiedTimer = null;
let aiConfigured = false;

const nextTurnId = () => "c-" + ++turnCounter;
const isStreaming = () => chatMessages.some((m) => m.role === "assistant" && !m.done);
const kindLabel = (it) => KIND[it.type] || it.type;

function latestReplyText() {
  for (let i = chatMessages.length - 1; i >= 0; i--) {
    const m = chatMessages[i];
    if (m.role === "assistant" && m.text && m.text.trim()) return m.text;
  }
  return lastAnswerText;
}

function nextSelectable(from, dir) {
  if (!items.length) return -1;
  for (let step = 0; step < items.length; step++) {
    const idx = (from + dir * step + items.length) % items.length;
    if (items[idx] && items[idx].type !== "section") return idx;
  }
  return -1;
}

function defaultPlaceholder() {
  return aiConfigured
    ? "Search apps, files, /clip, /meetings, /sh, or ask AI"
    : "Search apps, files, /clip, /meetings, /dictations, /sh";
}

function updatePreviewAndHint() {
  if (mode === "snip") {
    foot.textContent = aiConfigured
      ? "↩ ask AI or run selected action   ·   ↑↓ choose action   ·   esc close"
      : "Copied to clipboard   ·   ↩ run selected action   ·   ↑↓ choose   ·   esc close";
    return;
  }
  if (pinnedChat || !chatThread.hidden) {
    foot.textContent = isStreaming()
      ? "Replying…   ·   esc close"
      : "type a follow-up + ↩   ·   ↩ (empty) copy   ·   esc close";
    return;
  }
  if (!answer.hidden) {
    foot.textContent = "↩ copy output   ·   esc back";
    return;
  }
  const it = sel >= 0 ? items[sel] : null;
  const imgPath = it && (it.kind === "image" ? it.clip?.path || it.arg : null);
  if (imgPath && typeof imgPath === "string" && imgPath.startsWith("/")) {
    const nextSrc = "file://" + imgPath.split("/").map(encodeURIComponent).join("/");
    if (shot.dataset.src !== nextSrc) {
      shot.dataset.src = nextSrc;
      shot.src = nextSrc;
    }
    shot.classList.add("on");
  } else {
    shot.classList.remove("on");
  }
  if (!it) foot.textContent = "↓ clipboard, screenshots, recents   ·   /cmds slash help   ·   esc close";
  else if (it.type === "clip") foot.textContent = it.clip?.path ? "↩ restore to clipboard   ·   → reveal in Finder   ·   esc close" : "↩ restore to clipboard   ·   esc close";
  else if (it.type === "file" || it.type === "folder" || it.type === "app") foot.textContent = "↩ open   ·   → reveal in Finder   ·   esc close";
  else if (it.type === "sh") foot.textContent = "↩ run in zsh   ·   esc close";
  else if (it.type === "term") foot.textContent = "↩ open in Terminal   ·   esc close";
  else foot.textContent = "↩ run   ·   esc close";
}

function publish() {
  if (MIRROR) return;
  window.opensenses.mirror({
    query: q.value,
    placeholder: q.placeholder,
    items: pinnedChat ? [] : items.map((it) => ({ type: it.type, kind: it.kind, title: it.title, subtitle: it.subtitle || "" })),
    sel: pinnedChat ? -1 : sel,
    chat: pinnedChat && chatMessages.length ? chatMessages : null,
    answer: !pinnedChat && !answer.hidden ? lastAnswer : null,
    shot: shot.classList.contains("on") ? shot.src : null,
    foot: foot.textContent,
  });
}

function updateSelection({ scroll = false } = {}) {
  for (let i = 0; i < list.children.length; i++) {
    const el = list.children[i];
    if (el.classList.contains("item")) el.classList.toggle("sel", i === sel);
  }
  if (scroll && sel >= 0) list.children[sel]?.scrollIntoView({ block: "nearest" });
  updatePreviewAndHint();
  publish();
}

function renderListItems(interactive = true) {
  list.textContent = "";
  items.forEach((it, i) => {
    if (it.type === "section") {
      const li = document.createElement("li");
      li.className = "section";
      li.textContent = it.title;
      list.append(li);
      return;
    }
    const li = document.createElement("li");
    li.className = "item" + (i === sel ? " sel" : "");
    const k = document.createElement("span");
    k.className = "kind";
    k.textContent = kindLabel(it);
    const t = document.createElement("span");
    t.className = "title";
    t.textContent = it.title;
    const s = document.createElement("span");
    s.className = "sub";
    s.textContent = it.subtitle || "";
    li.append(k, t, s);
    if (interactive) {
      li.addEventListener("mousemove", (e) => {
        if (e.screenX === lastMouseX && e.screenY === lastMouseY) return;
        lastMouseX = e.screenX;
        lastMouseY = e.screenY;
        navigatingList = true;
        if (sel !== i) {
          sel = i;
          updateSelection();
        }
      });
      li.addEventListener("click", () => run(i));
    }
    list.append(li);
  });
  if (sel >= 0) list.children[sel]?.scrollIntoView({ block: "nearest" });
}

function render() {
  renderListItems(true);
  updatePreviewAndHint();
  publish();
}

function renderAnswer(a) {
  answer.hidden = false;
  list.textContent = "";
  items = [];
  sel = -1;
  answer.textContent = "";
  lastAnswerText = a.text || "";
  const who = document.createElement("span");
  who.className = "who";
  who.textContent = a.done ? "Shell output" : "Running…";
  answer.append(who);
  for (const st of a.steps || []) {
    const el = document.createElement("span");
    el.className = "step";
    el.textContent = st;
    answer.append(el);
  }
  if (a.error) {
    const e = document.createElement("span");
    e.className = "err";
    e.textContent = a.error;
    answer.append(e);
  } else {
    answer.append(document.createTextNode(a.text || ""));
  }
  answer.scrollTop = answer.scrollHeight;
}

function renderChatThread(messages, { mirror = false } = {}) {
  chatThread.hidden = false;
  answer.hidden = true;
  list.textContent = "";
  chatThread.textContent = "";
  for (const m of messages) {
    if (m.role === "user") {
      const row = document.createElement("div");
      row.className = "msg msg-user";
      if (m.image) {
        const img = document.createElement("img");
        img.className = "msg-img";
        img.src = m.image;
        img.alt = "Capture";
        row.append(img);
      }
      if (m.text) {
        const bubble = document.createElement("div");
        bubble.className = "msg-bubble";
        bubble.textContent = m.text;
        row.append(bubble);
      }
      chatThread.append(row);
      continue;
    }
    const row = document.createElement("div");
    row.className = "msg msg-assistant";
    const roleRow = document.createElement("div");
    roleRow.className = "msg-role-row";
    const role = document.createElement("span");
    role.className = "msg-role";
    role.textContent = "Assistant";
    roleRow.append(role);
    if (m.model) {
      const mod = document.createElement("span");
      mod.className = "msg-model";
      mod.textContent = `· ${m.model.split("/").pop()}`;
      roleRow.append(mod);
    }
    row.append(roleRow);
    if (m.error) {
      const err = document.createElement("div");
      err.className = "msg-err";
      err.textContent = m.error;
      row.append(err);
      if (m.needsAiConfig && !mirror) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "msg-action-btn";
        btn.textContent = "Open AI Settings";
        btn.addEventListener("click", () => window.opensenses.openSettings("ai"));
        row.append(btn);
      }
    } else if (m.text) {
      const body = document.createElement("div");
      body.className = "msg-body";
      window.renderPaletteMarkdown(m.text, body);
      row.append(body);
    }
    if (!m.done && !m.error && m.status) {
      const st = document.createElement("div");
      st.className = "msg-status";
      const dot = document.createElement("span");
      dot.className = "msg-status-dot";
      const label = document.createElement("span");
      label.textContent = m.status;
      st.append(dot, label);
      row.append(st);
    }
    chatThread.append(row);
  }
  chatThread.scrollTop = chatThread.scrollHeight;
}

function enterChatMode() {
  clearTimeout(timer);
  seq++;
  pinnedChat = true;
  mode = "chat";
  items = [];
  sel = -1;
  list.textContent = "";
  answer.hidden = true;
  answer.textContent = "";
  lastAnswer = null;
  shot.classList.remove("on");
  q.value = "";
  q.placeholder = "Ask a follow-up…";
}

async function search() {
  if (mode === "snip" || pinnedChat) return;
  const mine = ++seq;
  const text = q.value;
  if (!text.trim()) {
    items = [];
    sel = -1;
    render();
    return;
  }
  const fast = await window.opensenses.search({ q: text, files: false });
  if (mine !== seq || pinnedChat || mode === "snip") return;
  items = fast;
  sel = -1;
  navigatingList = false;
  render();
  clearTimeout(timer);
  if (text.trim().length >= 2 && !text.trim().startsWith("/")) {
    timer = setTimeout(async () => {
      const full = await window.opensenses.search({ q: text, files: true });
      if (mine !== seq || pinnedChat || mode === "snip") return;
      const current = navigatingList && sel >= 0 ? items[sel] : null;
      items = full;
      sel = current ? items.findIndex((x) => x.type === current.type && x.arg === current.arg) : -1;
      render();
    }, 120);
  }
}

async function loadHome() {
  const mine = ++seq;
  const shelf = await window.opensenses.search({ q: "", files: false });
  if (mine !== seq) return;
  items = shelf;
  sel = nextSelectable(0, 1);
  render();
}

function run(i, extra = {}) {
  if (mode === "snip") {
    const text = q.value.trim();
    if (i >= 0 && items[i] && (!aiConfigured || !text)) {
      const it = items[i];
      if (it.type === "open-ai-settings") {
        window.opensenses.openSettings("ai");
        window.opensenses.hide();
        return;
      }
      window.opensenses.run(it, { ...extra, image });
      return;
    }
    if (!aiConfigured) {
      if (items[0]) window.opensenses.run(items[0], { image });
      return;
    }
    const snipImg = image;
    image = null;
    const turnId = nextTurnId();
    enterChatMode();
    chatMessages.push(
      { turnId, role: "user", text: text || "What is in this image?", image: snipImg },
      { turnId, role: "assistant", text: "", status: "Thinking…", error: "", done: false },
    );
    renderChatThread(chatMessages);
    updatePreviewAndHint();
    publish();
    q.focus();
    window.opensenses.run({ type: "snip-send", arg: text }, { image: snipImg, turnId });
    return;
  }
  const it = i >= 0 ? items[i] : null;
  if (!it || it.type === "section") return;
  if (it.type === "fill") {
    q.value = it.arg;
    q.focus();
    void search();
    return;
  }
  if (it.type === "ai") {
    const turnId = nextTurnId();
    enterChatMode();
    chatMessages.push(
      { turnId, role: "user", text: it.arg, image: null },
      { turnId, role: "assistant", text: "", status: "Thinking…", error: "", done: false },
    );
    renderChatThread(chatMessages);
    updatePreviewAndHint();
    publish();
    q.focus();
    window.opensenses.run(it, { ...extra, turnId });
    return;
  }
  window.opensenses.run(it, extra);
}

if (MIRROR) {
  document.body.classList.add("mirror");
  q.readOnly = true;
  q.tabIndex = -1;
  if (closeBtn) closeBtn.hidden = true;
  let echoDrag = null;
  document.querySelector(".bar")?.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    echoDrag = { sx: e.screenX, sy: e.screenY, dx: 0, dy: 0, moved: false };
    window.opensenses.echoDragStart();
  });
  window.addEventListener("mousemove", (e) => {
    if (!echoDrag) return;
    echoDrag.dx = e.screenX - echoDrag.sx;
    echoDrag.dy = e.screenY - echoDrag.sy;
    if (Math.abs(echoDrag.dx) + Math.abs(echoDrag.dy) > 2) echoDrag.moved = true;
    window.opensenses.echoDragMove(echoDrag.dx, echoDrag.dy);
  });
  const finishDrag = () => {
    if (!echoDrag) return;
    const d = echoDrag;
    echoDrag = null;
    window.opensenses.echoDragEnd(d.dx, d.dy, d.moved);
  };
  window.addEventListener("mouseup", finishDrag);
  window.addEventListener("blur", finishDrag);
  document.getElementById("panel")?.addEventListener("mousedown", (e) => {
    if (e.target instanceof Element && e.target.closest(".bar")) return;
    window.opensenses.claimDisplay();
  });
  window.opensenses.on("palette:mirror", (s) => {
    q.hidden = true;
    qm.hidden = false;
    qmText.textContent = s.query || s.placeholder || "";
    qm.classList.toggle("placeholder", !s.query);
    qm.classList.toggle("answering", Boolean(s.answer) && !s.chat);
    items = s.items || [];
    sel = typeof s.sel === "number" ? s.sel : -1;
    if (s.shot) { shot.src = s.shot; shot.classList.add("on"); } else shot.classList.remove("on");
    if (s.chat && s.chat.length) renderChatThread(s.chat, { mirror: true });
    else if (s.answer) { chatThread.hidden = true; renderAnswer(s.answer); }
    else { chatThread.hidden = true; answer.hidden = true; renderListItems(false); }
    foot.textContent = s.foot || "";
  });
} else {
  closeBtn?.addEventListener("click", () => window.opensenses.hide());
  q.addEventListener("mousedown", () => { navigatingList = false; });
  q.addEventListener("input", () => {
    navigatingList = false;
    if (pinnedChat || mode === "snip") { publish(); return; }
    answer.hidden = true;
    lastAnswerText = "";
    lastAnswer = null;
    publish();
    void search();
  });

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      if (!answer.hidden && !pinnedChat) {
        answer.hidden = true;
        lastAnswerText = "";
        lastAnswer = null;
        void search();
        q.focus();
        return;
      }
      window.opensenses.hide();
    } else if (e.key === "ArrowDown" || (e.key === "Tab" && !e.shiftKey && !pinnedChat && mode === "search")) {
      if (pinnedChat && mode !== "snip") return;
      e.preventDefault();
      navigatingList = true;
      if (mode === "search" && !items.length && !q.value.trim() && answer.hidden) { void loadHome(); return; }
      if (items.length) { sel = sel < 0 ? nextSelectable(0, 1) : nextSelectable(sel + 1, 1); updateSelection({ scroll: true }); }
    } else if (e.key === "ArrowUp" || (e.key === "Tab" && e.shiftKey && !pinnedChat && mode === "search")) {
      if (pinnedChat && mode !== "snip") return;
      e.preventDefault();
      navigatingList = true;
      if (items.length) { sel = sel < 0 ? nextSelectable(items.length - 1, -1) : nextSelectable(sel - 1, -1); updateSelection({ scroll: true }); }
    } else if (e.key === "ArrowLeft") {
      navigatingList = false;
    } else if (e.key === "ArrowRight") {
      if (pinnedChat || mode !== "search" || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      const atEnd = q.selectionStart === q.value.length && q.selectionEnd === q.value.length;
      const it = sel >= 0 ? items[sel] : null;
      if (it && ["file", "folder", "app"].includes(it.type) && answer.hidden && (navigatingList || atEnd)) {
        e.preventDefault();
        run(sel, { reveal: true });
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (pinnedChat && mode !== "snip") {
        const follow = q.value.trim();
        if (follow) {
          if (isStreaming()) return;
          const turnId = nextTurnId();
          q.value = "";
          chatMessages.push(
            { turnId, role: "user", text: follow, image: null },
            { turnId, role: "assistant", text: "", status: "Thinking…", error: "", done: false },
          );
          renderChatThread(chatMessages);
          updatePreviewAndHint();
          publish();
          window.opensenses.run({ type: "ai-followup", arg: follow }, { turnId });
          return;
        }
        const latest = latestReplyText();
        if (latest) {
          window.opensenses.copy(latest);
          clearTimeout(copiedTimer);
          foot.textContent = "Copied   ·   type a follow-up + ↩   ·   esc close";
          copiedTimer = setTimeout(() => updatePreviewAndHint(), 1800);
        }
        return;
      }
      if (!answer.hidden) {
        if (lastAnswerText) window.opensenses.copy(lastAnswerText);
        window.opensenses.hide();
        return;
      }
      if (mode === "snip") {
        if (sel >= 0 && items[sel] && (!aiConfigured || !q.value.trim())) run(sel, { reveal: e.metaKey });
        else run(-1);
        return;
      }
      if (sel < 0 && items.length) sel = nextSelectable(0, 1);
      run(sel);
    }
  }, true);

  const onOpen = (opts) => {
    clearTimeout(timer);
    clearTimeout(copiedTimer);
    seq++;
    aiConfigured = Boolean(opts.aiConfigured);
    mode = opts.mode === "answer" ? "chat" : opts.mode || "search";
    image = opts.image || null;
    pinnedChat = mode === "snip" || mode === "chat";
    chatMessages = [];
    chatThread.hidden = true;
    chatThread.textContent = "";
    answer.hidden = true;
    answer.textContent = "";
    lastAnswerText = "";
    lastAnswer = null;
    q.value = opts.text || "";
    shot.classList.toggle("on", Boolean(image));
    if (image) { shot.dataset.src = image; shot.src = image; } else shot.dataset.src = "";
    q.placeholder = mode === "snip"
      ? (aiConfigured ? "Ask AI about this capture, or choose an action below" : "Snip copied to clipboard — choose an action below or press Esc")
      : mode === "chat"
        ? "Ask a follow-up…"
        : defaultPlaceholder();
    if (mode === "snip") {
      const dims = opts.width && opts.height ? `${opts.width}×${opts.height}` : "image";
      items = [
        { type: "copy-image", title: "Copy Image to Clipboard", subtitle: `Already copied (${dims}) · Return copies again & closes`, arg: opts.path || "" },
        ...(opts.path
          ? [
              { type: "copy", title: "Copy File Path", subtitle: opts.path, arg: opts.path },
              { type: "file", title: "Open Snip File", subtitle: "⌘↩ reveals in Finder", arg: opts.path },
            ]
          : []),
        ...(!aiConfigured
          ? [{ type: "open-ai-settings", title: "Configure Optional AI (BYOK)…", subtitle: "Add an API key or local model to ask questions about snips", arg: "" }]
          : []),
      ];
      sel = aiConfigured ? -1 : 0;
    } else {
      items = [];
      sel = -1;
    }
    navigatingList = false;
    render();
    if (mode === "search" && q.value.trim()) void search();
    q.focus();
    q.select();
  };
  window.opensenses.on("palette:open", onOpen);
  window.opensenses.opened().then((opts) => opts && onOpen(opts));

  window.opensenses.on("palette:answer", (a) => {
    if (a.pinned) {
      if (!pinnedChat || mode !== "chat") enterChatMode();
      let msg = a.turnId ? chatMessages.find((m) => m.role === "assistant" && m.turnId === a.turnId) : null;
      if (!msg) {
        const tid = a.turnId || nextTurnId();
        if (a.question || a.image) chatMessages.push({ turnId: tid, role: "user", text: a.question || "", image: a.image || null });
        msg = { turnId: tid, role: "assistant", text: "", status: "", error: "", done: false };
        chatMessages.push(msg);
      }
      if (typeof a.model === "string" && a.model) msg.model = a.model;
      if (typeof a.text === "string") msg.text = a.text;
      if (typeof a.status === "string") msg.status = a.done ? "" : a.status;
      if (a.error) { msg.error = a.error; msg.status = ""; msg.needsAiConfig = Boolean(a.needsAiConfig); }
      if (a.done) msg.done = true;
      lastAnswer = a;
      lastAnswerText = latestReplyText();
      renderChatThread(chatMessages);
      updatePreviewAndHint();
      publish();
      return;
    }
    lastAnswer = a;
    renderAnswer(a);
    updatePreviewAndHint();
    publish();
  });
}

new ResizeObserver(() => window.opensenses.resize(Math.ceil(document.getElementById("panel").getBoundingClientRect().height) + 16)).observe(document.getElementById("panel"));
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => e.preventDefault());
