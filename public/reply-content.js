import { Lexer, Parser, Renderer } from "/vendor/marked.esm.js";

const esc = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
const cellsKey = (cells) => JSON.stringify(cells.map((cell) => cell.text));
function localFile(value) {
  return (
    value &&
    !value.includes("\0") &&
    !/^[a-z][\w+.-]*:|^\/\/|[\r\n<>|]/i.test(value) &&
    /(?:^|[\\/])[^\\/]+\.[a-z][\w-]{0,14}$/i.test(value)
  );
}
function fileButton(value, label, messageId, link = false) {
  return (
    '<button type="button" class="reply-file" data-file-ref="' +
    esc(value) +
    '" data-file-message="' +
    esc(messageId) +
    '" data-file-format="' +
    (link ? "link" : "path") +
    '" title="打开工作区文件">' +
    label +
    "</button>"
  );
}
function indexTables(tokens) {
  const byHeader = new Map();
  for (const token of tokens) {
    if (token.type !== "table") continue;
    const key = cellsKey(token.header);
    byHeader.set(key, byHeader.has(key) ? null : token);
  }
  return byHeader;
}
function additionalRows(before, after) {
  const counts = new Map();
  for (const row of before) {
    const key = cellsKey(row);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const added = new Set();
  after.forEach((row, i) => {
    const key = cellsKey(row);
    const count = counts.get(key) || 0;
    if (!count) added.add(i);
    else if (count === 1) counts.delete(key);
    else counts.set(key, count - 1);
  });
  return { added, keptAll: counts.size === 0 };
}

// 只让 Markdown 的结构产生 DOM。原始 HTML 与未获准的 URL 按普通文本显示。
class ReplyRenderer extends Renderer {
  constructor(previous, present, merged, sessionId, messageId) {
    super();
    Object.assign(this, { previous, present, merged, sessionId, messageId, tableIndex: 0 });
    this.fileMessageId = messageId;
  }
  html({ text }) {
    return /^<br\s*\/?>$/i.test(text) ? "<br>" : esc(text);
  }
  text(token) {
    if (token.tokens) return this.parser.parseInline(token.tokens);
    if (localFile(token.text.trim()) && !/\s/.test(token.text.trim()))
      return fileButton(token.text.trim(), esc(token.text.trim()), this.fileMessageId);
    return super.text({ ...token, escaped: false });
  }
  image({ text }) {
    return esc(text);
  }
  link({ href, text }) {
    if (localFile(href)) return fileButton(href, esc(text), this.fileMessageId, true);
    if (/^https?:\/\//i.test(href)) {
      try {
        const url = new URL(href);
        return (
          '<a href="' +
          esc(url.href) +
          '" target="_blank" rel="noopener noreferrer">' +
          esc(text) +
          "</a>"
        );
      } catch {
        /* 不完整的流式链接先按文本显示。 */
      }
    }
    return esc(text);
  }
  codespan({ text }) {
    const code = "<code>" + esc(text) + "</code>";
    return localFile(text) ? fileButton(text, code, this.fileMessageId) : code;
  }
  code({ text, lang }) {
    const language = (lang || "").split(/\s+/)[0] || "代码";
    return (
      '<div class="reply-code"><div class="reply-toolbar"><span>' +
      esc(language) +
      '</span><button type="button" data-copy="code">复制代码</button></div><pre><code>' +
      esc(text) +
      "</code></pre></div>"
    );
  }
  table(token) {
    const keys = cellsKey(token.header);
    const prev = this.present.get(keys) === token && this.previous?.tables.get(keys);
    const key = JSON.stringify([this.sessionId, this.messageId, this.tableIndex++]);
    let rows = token.rows,
      added = new Set(),
      controls = "";
    if (prev?.rows.length && rows.length) {
      const difference = additionalRows(prev.rows, rows);
      if (difference.keptAll) added = difference.added;
      else if (difference.added.size) {
        // 沿用精确行值。第一列相同但内容改变的行可能是修订，不能判为新增。
        const previousKeys = new Set(prev.rows.map((r) => r[0].text));
        const extra = rows.filter((r, i) => difference.added.has(i));
        if (extra.every((row) => !previousKeys.has(row[0].text))) {
          const merging = this.merged.has(key);
          if (merging) {
            rows = prev.rows.concat(extra);
            added = new Set(extra.map((_, i) => prev.rows.length + i));
          }
          controls =
            '<button type="button" data-merge-table="' +
            esc(key) +
            '" aria-pressed="' +
            merging +
            '">' +
            (merging ? "查看原表" : "合并到上表") +
            "</button>";
        }
      }
    }
    const renderRow = (cells, tag) =>
      cells
        .map(
          (cell) =>
            "<" +
            tag +
            (cell.header ? ' scope="col"' : "") +
            ">" +
            this.parser.parseInline(cell.tokens) +
            "</" +
            tag +
            ">",
        )
        .join("");
    const renderedRows = rows
      .map((row, i) => {
        // 合并视图中的历史文件按钮仍由当时产生链接的那条回复授权。
        this.fileMessageId =
          rows !== token.rows && i < prev.rows.length ? this.previous.id : this.messageId;
        return (
          "<tr" + (added.has(i) ? ' data-added="true"' : "") + ">" + renderRow(row, "td") + "</tr>"
        );
      })
      .join("");
    this.fileMessageId = this.messageId;
    const caption = added.size ? "较上表新增 " + added.size + " 行" : "";
    return (
      '<section class="reply-table"><div class="reply-toolbar"><span>' +
      caption +
      "</span>" +
      controls +
      '<button type="button" data-copy="table">复制表格</button></div><div class="reply-table-scroll"><table><thead><tr>' +
      renderRow(token.header, "th") +
      "</tr></thead><tbody>" +
      renderedRows +
      "</tbody></table></div></section>"
    );
  }
}

function tsv(table) {
  function cellText(cell) {
    let text = cell.innerText;
    // 电子表格把公式样式文本当作公式执行；保留普通负数，其他此类单元格作为文本粘贴。
    if (/^\s*[=+@-]/.test(text) && !/^[+-]?\d+(?:\.\d+)?$/.test(text)) text = "'" + text;
    return /["\r\n\t]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
  }
  return Array.from(table.rows, (row) => Array.from(row.cells, cellText).join("\t")).join("\n");
}

export function bindReplyContent({ container, currentSession, api, toast, redraw }) {
  const merged = new Set();
  const cache = new Map();
  let selected;
  const dialog = document.getElementById("reply-copy-dialog");
  const manual = document.getElementById("reply-copy-text");
  container.addEventListener("click", async (event) => {
    const control = event.target.closest("button");
    if (!control) return;
    const sessionId = currentSession()?.id;
    if (control.hasAttribute("data-merge-table")) {
      const k = control.dataset.mergeTable;
      if (merged.has(k)) merged.delete(k);
      else merged.add(k);
      redraw();
      return;
    }
    if (control.hasAttribute("data-file-ref")) {
      const messageId = control.dataset.fileMessage;
      try {
        const result = await api("/api/reply/open-file", {
          sessionId,
          messageId,
          reference: control.dataset.fileRef,
          format: control.dataset.fileFormat,
        });
        if (currentSession()?.id === sessionId)
          toast(result.action === "preview" ? "已请求系统预览文件" : "已请求在文件管理器中显示");
      } catch (error) {
        if (currentSession()?.id === sessionId) toast(error.message);
      }
      return;
    }
    if (!control.hasAttribute("data-copy")) return;
    const isCode = control.dataset.copy === "code";
    const value = isCode
      ? control.closest(".reply-code").querySelector("pre code").textContent
      : tsv(control.closest(".reply-table").querySelector("table"));
    try {
      await navigator.clipboard.writeText(value);
      if (currentSession()?.id === sessionId)
        toast(isCode ? "代码已复制" : "表格已复制，可粘贴到电子表格");
    } catch {
      if (currentSession()?.id !== sessionId) return;
      manual.value = value;
      if (!dialog.open) dialog.showModal();
      manual.focus();
      manual.select();
    }
  });
  return function forConversation(sessionId) {
    if (sessionId !== selected) {
      cache.clear();
      merged.clear();
      if (dialog.open) dialog.close();
      selected = sessionId;
    }
    let previous;
    return (messageId, text) => {
      let source = cache.get(messageId);
      if (!source || source.text !== text) {
        if (source) merged.clear();
        const tokens = Lexer.lex(text, { gfm: true, breaks: true });
        source = { text, tokens, tables: indexTables(tokens) };
        cache.set(messageId, source);
      }
      const renderer = new ReplyRenderer(previous, source.tables, merged, sessionId, messageId);
      previous = { id: messageId, tables: source.tables };
      return Parser.parse(source.tokens, { renderer, gfm: true, breaks: true });
    };
  };
}
