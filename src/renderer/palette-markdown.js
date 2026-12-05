// Safe DOM-based Markdown renderer for inline AI answers (no innerHTML).
(function () {
  function appendInline(parent, text) {
    const re = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\((https?:\/\/[^)\s]+)\))/g;
    let last = 0;
    let m;
    while ((m = re.exec(text))) {
      if (m.index > last) parent.append(document.createTextNode(text.slice(last, m.index)));
      const tok = m[0];
      if (tok.startsWith("`")) {
        const el = document.createElement("code");
        el.textContent = tok.slice(1, -1);
        parent.append(el);
      } else if (tok.startsWith("**")) {
        const el = document.createElement("strong");
        el.textContent = tok.slice(2, -2);
        parent.append(el);
      } else if (tok.startsWith("*")) {
        const el = document.createElement("em");
        el.textContent = tok.slice(1, -1);
        parent.append(el);
      } else if (tok.startsWith("[")) {
        const lm = tok.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/);
        if (lm) {
          const a = document.createElement("a");
          a.textContent = lm[1];
          a.href = lm[2];
          a.addEventListener("click", (e) => {
            e.preventDefault();
            window.opensenses.openExternal(lm[2]);
          });
          parent.append(a);
        } else {
          parent.append(document.createTextNode(tok));
        }
      }
      last = re.lastIndex;
    }
    if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
  }

  function renderMarkdown(text, container) {
    const parts = String(text || "").split(/(```[\s\S]*?```)/g);
    for (const part of parts) {
      if (!part) continue;
      if (part.startsWith("```") && part.endsWith("```")) {
        const inner = part.slice(3, -3).replace(/^[a-zA-Z0-9_-]*\n/, "");
        const pre = document.createElement("pre");
        const code = document.createElement("code");
        code.textContent = inner.replace(/\n$/, "");
        pre.append(code);
        container.append(pre);
        continue;
      }
      const blocks = part.trim().split(/\n{2,}/);
      for (const block of blocks) {
        if (!block.trim()) continue;
        const lines = block.split("\n");
        if (lines.every((l) => /^\s*[-*]\s+/.test(l))) {
          const ul = document.createElement("ul");
          for (const l of lines) {
            const li = document.createElement("li");
            appendInline(li, l.replace(/^\s*[-*]\s+/, ""));
            ul.append(li);
          }
          container.append(ul);
        } else {
          const p = document.createElement("p");
          lines.forEach((line, idx) => {
            if (idx > 0) p.append(document.createElement("br"));
            appendInline(p, line);
          });
          container.append(p);
        }
      }
    }
  }

  window.renderPaletteMarkdown = renderMarkdown;
})();
