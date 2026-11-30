import { maxFileBytes } from "./read-attachment.js";

export function describeFile(file) {
  const size = file.size < 1024 ? file.size + " B"
    : file.size < 1024 * 1024 ? (file.size / 1024).toFixed(1) + " KiB"
    : (file.size / (1024 * 1024)).toFixed(1) + " MiB";
  return file.name + " · " + size;
}

export function bindQaComposer({el, message, request, history, navigate, getScope}) {
  let pending = false;
  let submittedKey = null;
  let composerEpoch = 0;
  const dialog = el("composer");
  const input = el("task-requirement");
  const titleInput = el("task-name");
  const picker = el("file");
  let selectedDocument = null;
  let manualDraft = "";
  let documentError = "";
  let customTitle = false;
  function checkFile(file) {
    if (!/\.(docx|txt|md|markdown)$/i.test(file.name))
      return "请选择 Word（.docx）、Markdown 或 TXT 文件。";
    if (!file.size) return "所选文档为空，请更换文档。";
    if (file.size > maxFileBytes) return "单份文档最多 20 MiB，请更换文档。";
    return "";
  }
  function updateControls() {
    for (const control of [titleInput, picker, el("remove-document"), el("cancel")])
      control.disabled = pending;
    const file = selectedDocument;
    input.required = !file;
    input.disabled = pending;
    el("document-row").hidden = !file;
    el("document-summary").textContent = file ? describeFile(file) : "";
    el("file-action").textContent = file ? "更换文档" : "选择文档";
    el("source-label").textContent = file ? "文档任务指令（选填）" : "任务指令";
    el("submit").disabled = pending || Boolean(documentError);
    el("submit").textContent = pending ? "正在提交…" : "开始运行";
  }
  function selectDocument(file) {
    if (selectedDocument && submittedKey?.source === selectedDocument) submittedKey = null;
    // 文档指令与所选原件绑定；移除文档后可继续编辑原来的手写草稿。
    if (file) {
      if (!selectedDocument) manualDraft = input.value;
      input.value = "";
    } else if (selectedDocument) {
      input.value = manualDraft;
      manualDraft = "";
    }
    selectedDocument = file;
    documentError = file ? checkFile(file) : "";
    if (!customTitle) {
      const fileTitle = file && file.name.replace(/\.[^.]+$/, "").trim();
      titleInput.value = file ? (fileTitle || file.name).slice(0, titleInput.maxLength) : "";
    }
    message("create-error", documentError);
    updateControls();
  }

  input.maxLength = 8000;
  titleInput.maxLength = 120;
  titleInput.oninput = () => { customTitle = Boolean(titleInput.value.trim()); };
  picker.onchange = () => {
    const file = picker.files[0];
    picker.value = "";
    if (file) selectDocument(file);
  };
  el("remove-document").onclick = () => {
    selectDocument(null);
    input.focus();
  };
  el("new-run").onclick = () => {
    ++composerEpoch;
    message("create-error", documentError);
    dialog.showModal();
    titleInput.focus();
  };
  el("cancel").onclick = () => dialog.close();
  dialog.oncancel = event => { if (pending) event.preventDefault(); };
  dialog.onclose = () => {
    ++composerEpoch;
    selectDocument(null);
  };
  input.oninput = () => message("create-error", "");
  el("create-form").onsubmit = async (event) => {
    event.preventDefault();
    if (el("submit").disabled) return;
    const file = selectedDocument;
    const title = titleInput.value.trim();
    const instruction = input.value.trim();
    if (!title || (!file && !instruction)) {
      message("create-error", "请填写任务名称，并选择文档或填写任务指令。");
      return;
    }
    // 使用已选 File 对象绑定重试；同名同大小的另一版文件也要用新的提交标识。
    const source = file || instruction;
    if (!submittedKey || submittedKey.title !== title || submittedKey.source !== source || submittedKey.instruction !== instruction)
      submittedKey = { title, source, instruction, id: crypto.randomUUID() };
    const requestId = submittedKey.id;
    let options;
    if (file) {
      const form = new FormData();
      form.append("title", title);
      form.append("requestId", requestId);
      form.append("document", file);
      if (instruction) form.append("instruction", instruction);
      options = { method: "POST", body: form };
    } else {
      options = {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, requirement: instruction, requestId }),
      };
    }
    const epoch = composerEpoch,
      routeEpoch = getScope();
    message("create-error", "");
    pending = true;
    updateControls();
    try {
      const run = await request("", options);
      if (!run.id) throw new Error("服务未返回运行编号，可重试本次提交。");
      submittedKey = null;
      void history();
      if (dialog.open && epoch === composerEpoch && routeEpoch === getScope()) {
        // 提交成功后结束这份草稿，避免下次新建沿用上一份的标题或手填正文。
        customTitle = false;
        manualDraft = "";
        el("create-form").reset();
        dialog.close();
        navigate(run.id);
      }
    } catch (err) {
      if (dialog.open && epoch === composerEpoch)
        message("create-error", err.message);
    } finally {
      pending = false;
      updateControls();
    }
  };
}
