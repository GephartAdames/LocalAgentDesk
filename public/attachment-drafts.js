import { hasBody, maxFileBytes, readLocalAttachment } from "./read-attachment.js";

const allowed = /\.(docx|pdf|md|markdown|txt|png|jpe?g|webp)$/i;
const maxFiles = 12;
const maxMaterialBytes = 640 * 1024;
const maxOriginals = 8;
const maxOriginalBytes = 20 * 1024 * 1024;
const encoder = new TextEncoder();

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function actionButton(text, label, onClick) {
  const button = element("button", text);
  button.type = "button";
  button.setAttribute("aria-label", label);
  button.onclick = onClick;
  return button;
}

function selectedOriginal(entry, image, vision) {
  return vision && image.assetRef && entry.selected.has(image.id);
}

function usable(entry, vision) {
  const { material } = entry;
  return (
    !!material &&
    (hasBody(material) ||
      material.images.some((image) => image.status === "ready" || selectedOriginal(entry, image, vision)))
  );
}

function skippedOriginal(entry, image, vision) {
  return vision && image.assetRef && !entry.selected.has(image.id) && !entry.textOnly.has(image.id);
}

function missingText(entry, image, vision) {
  return skippedOriginal(entry, image, vision) || (image.status !== "ready" && !selectedOriginal(entry, image, vision));
}

function needsAttention(entry, vision) {
  return (
    entry.busy ||
    entry.retries.size > 0 ||
    !usable(entry, vision) ||
    (!entry.partial &&
      entry.material.images.some((image) => missingText(entry, image, vision)))
  );
}

function originalUsage(entries) {
  const usage = { count: 0, bytes: 0 };
  for (const entry of entries) {
    for (const image of entry.material?.images || []) {
      if (selectedOriginal(entry, image, true)) {
        usage.count++;
        usage.bytes += image.assetBytes;
      }
    }
  }
  return usage;
}

function fits(usage, image) {
  return usage.count < maxOriginals && usage.bytes + image.assetBytes <= maxOriginalBytes;
}

function materialForSend(entry, vision) {
  return {
    ...entry.material,
    images: entry.material.images.map((image) => {
      if (selectedOriginal(entry, image, vision)) return image;
      if (skippedOriginal(entry, image, vision) || image.status === "original")
        return { id: image.id, label: image.label, status: "failed", error: "原图未选入本次消息" };
      const { assetRef: _assetRef, assetBytes: _assetBytes, ...ocr } = image;
      return ocr;
    }),
  };
}

function describe(material) {
  if (material.kind === "text") return "文本已读取";
  const parts = [];
  if (hasBody(material)) parts.push("正文已读取");
  if (material.tableCount) parts.push(material.tableCount + " 张表");
  if (material.images.length) {
    const read = material.images.filter(
      (image) => image.status === "ready",
    ).length;
    const originals = material.images.filter((image) => image.status === "original").length;
    if (originals) parts.push("原图已就绪 " + originals + " 张");
    if (read || !originals) parts.push("图片文字 " + read + "/" + material.images.length);
  }
  return parts.join(" · ");
}

export function bindAttachmentDrafts({ getKey, canAdd, supportsImage, onChange, notify }) {
  const picker = document.getElementById("attachment-input");
  const addButton = document.getElementById("attach-files");
  const list = document.getElementById("draft-attachments");
  const summary = document.getElementById("draft-attachment-summary");
  const count = document.getElementById("draft-attachment-count");
  const sizeError = document.getElementById("attachment-size-error");
  const form = document.getElementById("composer");
  const dropArea = form.closest(".center");
  const entries = new Map();
  const readers = [];
  let activeReads = 0;
  let chooser,
    lastRender,
    revision = 0,
    dragging = 0;

  const forKey = (key) =>
    Array.from(entries.values()).filter((entry) => entry.key === key);
  function changed() {
    revision++;
    onChange();
  }
  function remove(entry) {
    entries.delete(entry.id);
    entry.controller.abort();
    changed();
  }
  async function readInTurn(entry, imageId, preferOriginal) {
    if (activeReads >= 3) await new Promise((resolve) => readers.push(resolve));
    else activeReads++;
    try {
      entry.controller.signal.throwIfAborted();
      return await readLocalAttachment(entry.file, entry.controller.signal, imageId, preferOriginal);
    } finally {
      const next = readers.shift();
      if (next) next();
      else activeReads--;
    }
  }

  async function parse(entry, failedImage, forText = false, visualModel = supportsImage()) {
    if (
      !entries.has(entry.id) ||
      entry.busy ||
      (failedImage && entry.retries.has(failedImage.id))
    )
      return;
    entry.partial = false;
    entry.edit++;
    if (failedImage) entry.retries.add(failedImage.id);
    else {
      entry.busy = true;
      entry.error = "";
    }
    changed();
    try {
      const result = await readInTurn(entry, failedImage?.id, !forText && visualModel);
      // 完成读取时，用户可能已移除文件或切换到另一个同名会话。
      if (!entries.has(entry.id)) return;
      if (failedImage) {
        if (result.image?.id !== failedImage.id || (forText && result.image.status === "original"))
          throw new Error("返回的图片与所选图片不一致");
        entry.material = {
          ...entry.material,
          images: entry.material.images.map((image) => image.id === failedImage.id ? result.image : image),
        };
      } else {
        if (
          result.name !== entry.file.name ||
          !Array.isArray(result.images) ||
          typeof result.text !== "string"
        )
          throw new Error("没有取得有效的附件读取结果");
        entry.material = result;
      }
      // 逐图重试保留勾选意图；限额按同一草稿下所有文件的已选原图合计。
      const candidates = forText ? [] : failedImage ? [result.image] : entry.material.images;
      const selectedBefore = failedImage && !forText && entry.selected.delete(failedImage.id);
      const usage = originalUsage(forKey(entry.key));
      for (const image of candidates) {
        if (image.assetRef && (!failedImage?.assetRef || selectedBefore) && fits(usage, image)) {
          entry.selected.add(image.id);
          usage.count++;
          usage.bytes += image.assetBytes;
        }
      }
    } catch (error) {
      if (!entries.has(entry.id)) return;
      if (failedImage) {
        entry.material.images = entry.material.images.map((image) =>
          image.id === failedImage.id
            ? { ...image, status: "failed", error: error.message }
            : image,
        );
      } else entry.error = error.message || "附件读取失败";
    } finally {
      if (failedImage) entry.retries.delete(failedImage.id);
      else entry.busy = false;
      if (entries.has(entry.id)) {
        entry.bytes = entry.material
          ? encoder.encode(JSON.stringify(materialForSend(entry, false))).length
          : 0;
        changed();
      }
    }
  }

  function add(files, key, visualModel = supportsImage()) {
    if (key == null) return;
    for (const file of files) {
      if (forKey(key).length >= maxFiles) {
        notify("一条消息最多添加 " + maxFiles + " 份附件");
        break;
      }
      const id = crypto.randomUUID();
      const entry = {
        id,
        key,
        file,
        busy: false,
        partial: false,
        edit: 0,
        selected: new Set(),
        textOnly: new Set(),
        retries: new Set(),
        controller: new AbortController(),
      };
      entries.set(id, entry);
      if (!allowed.test(file.name)) entry.error = "暂不支持此格式";
      else if (file.size > maxFileBytes)
        entry.error = "超过单个文件 20 MiB 的限制";
      else if (!file.size) entry.error = "文件为空";
      if (entry.error) {
        entry.invalid = true;
        changed();
      } else void parse(entry, undefined, false, visualModel);
    }
  }

  function card(entry, expanded, vision, usage) {
    const { file, material } = entry;
    const node = element("section", "", "attachment-card");
    node.dataset.entry = entry.id;
    node.setAttribute("aria-label", file.name);
    const head = element("div", "", "attachment-head");
    const name = element("span", file.name, "attachment-name");
    name.title = file.name;
    head.append(
      name,
      element(
        "span",
        entry.busy ? "正在读取…" : entry.error || describe(material),
        "attachment-status",
      ),
    );
    if (!entry.busy && !usable(entry, vision)) node.dataset.failed = "";
    if (entry.error) {
      if (!entry.invalid)
        head.append(
          actionButton(
            "重试",
            "重试读取 " + file.name,
            () => void parse(entry),
          ),
        );
    }
    head.append(actionButton("×", "移除 " + file.name, () => remove(entry)));
    node.append(head);
    if (material?.images.length) {
      const available = material.images.filter((image) => image.assetRef);
      const chosen = available.filter((image) => selectedOriginal(entry, image, vision));
      let delivery = "本次仅读取文字";
      if (vision && chosen.length) delivery = "将发送原图 · " + chosen.map((image) => image.label).join("、");
      if (vision && available.length > chosen.length) delivery += "（已选 " + chosen.length + "/" + available.length + "）";
      if (vision && !available.length) delivery = "原图不可用";
      if (!vision) delivery += "（当前模型未启用图片输入）";
      node.append(element("div", delivery, "attachment-delivery"));
      const details = element("details");
      details.dataset.images = entry.id;
      const failed = material.images.filter(
        (image) => image.status === "failed",
      );
      details.open = expanded.get(entry.id) ?? Boolean(failed.length);
      details.append(element("summary", vision && available.length ? "选择原图与查看识别结果" : "查看图片识别结果"));
      if (vision && available.some((image) => !entry.selected.has(image.id) && !fits(usage, image))) {
        details.append(element("div", "每条消息最多 8 张原图、合计 20 MiB，可先取消其他原图再选择。"));
      }
      const rows = element("ul", "", "attachment-images");
      for (const image of material.images) {
        const row = element("li");
        const retrying = entry.retries.has(image.id);
        if (vision && image.assetRef) {
          const label = element("label", "", "attachment-original");
          const check = element("input");
          check.type = "checkbox";
          check.setAttribute("aria-label", "发送" + image.label + "原图");
          check.checked = entry.selected.has(image.id);
          check.disabled = retrying || (!check.checked && !fits(usage, image));
          label.title = !check.checked && !fits(usage, image)
            ? "每条消息最多 8 张原图、合计 20 MiB，可先取消其他原图"
            : check.checked ? "取消勾选后仅读取本机识别的文字" : "随消息发送" + image.label + "原图";
          check.onchange = () => {
            if (check.checked) {
              entry.selected.add(image.id);
              entry.textOnly.delete(image.id);
            } else {
              entry.selected.delete(image.id);
              entry.textOnly.add(image.id);
            }
            entry.edit++;
            entry.partial = false;
            changed();
          };
          label.append(check, document.createTextNode("原图"));
          row.append(label);
        } else if (vision) row.append(element("span", "原图不可用"));
        if (skippedOriginal(entry, image, vision)) {
          row.append(element("span", image.label + " · 原图未选入本次消息"));
        } else if (image.status === "ready") {
          const recognized = element("details");
          recognized.dataset.images = entry.id + "/" + image.id;
          recognized.open = expanded.get(recognized.dataset.images) || false;
          recognized.append(
            element("summary", image.label + " · 已识别文字"),
            element("div", image.text, "attachment-ocr"),
          );
          row.append(recognized);
        } else
          row.append(
            element(
              "span",
              image.label +
                " · " +
                (retrying ? "正在读取…" : image.status === "original" ? "由模型读取原图" : image.error || "读取失败"),
            ),
          );
        if (image.status === "failed") {
          const retry = actionButton(
            "重试",
            "重试 " + image.label,
            () => void parse(entry, image, !vision || entry.textOnly.has(image.id)),
          );
          retry.disabled = retrying;
          row.append(retry);
        }
        rows.append(row);
      }
      details.append(rows);
      node.append(details);
      if (usable(entry, vision) && material.images.some((image) =>
        missingText(entry, image, vision) && (image.status === "failed" || skippedOriginal(entry, image, vision)),
      )) {
        const label = element("label", "", "attachment-partial");
        const check = element("input");
        check.type = "checkbox";
        check.checked = entry.partial;
        check.disabled = entry.retries.size > 0;
        check.onchange = () => {
          entry.partial = check.checked;
          entry.edit++;
          changed();
        };
        label.append(check, document.createTextNode("仅发送已读取的内容"));
        node.append(label);
      }
    }
    return node;
  }

  function tooLarge(items) {
    const separators = 2 + Math.max(0, items.length - 1);
    return (
      items.reduce((bytes, entry) => bytes + (entry.bytes || 0), separators) >
      maxMaterialBytes
    );
  }

  function refresh() {
    const key = getKey();
    const items = forKey(key);
    const vision = supportsImage();
    // 模型读图模式中只有用户明确取消原图才读取文字。超出配额的图片留待用户选择。
    for (const entry of items) {
      if (entry.busy || entry.retries.size || entry.partial) continue;
      const unread = entry.material?.images.find((image) => image.status === "original" && (!vision || entry.textOnly.has(image.id)));
      if (unread) queueMicrotask(() => {
        if (entry.key === getKey() && entry.material.images.includes(unread) && (!supportsImage() || entry.textOnly.has(unread.id)))
          void parse(entry, unread, true);
      });
    }
    addButton.disabled = !canAdd() || items.length >= maxFiles;
    const oversized = tooLarge(items);
    sizeError.hidden = !oversized;
    if (lastRender?.key !== key || lastRender.revision !== revision || lastRender.vision !== vision) {
      const expanded = new Map(
        Array.from(list.querySelectorAll("details"), (d) => [
          d.dataset.images,
          d.open,
        ]),
      );
      const focus = document.activeElement;
      const focusEntry = focus?.closest(".attachment-card")?.dataset.entry;
      const focusLabel = focus?.getAttribute("aria-label");
      lastRender = { key, revision, vision };
      const usage = originalUsage(items);
      list.replaceChildren(...items.map((entry) => card(entry, expanded, vision, usage)));
      list.hidden = !items.length;
      summary.hidden = !items.length;
      count.textContent = items.length ? `已附加 ${items.length} 个文件` : "";
      if (focusEntry) {
        const node = list.querySelector(
          '[data-entry="' + CSS.escape(focusEntry) + '"]',
        );
        const matching = Array.from(
          node?.querySelectorAll("button,input,summary") || [],
        ).find(
          (el) =>
            el.tagName === focus.tagName &&
            el.getAttribute("aria-label") === focusLabel &&
            !el.disabled,
        );
        (
          matching ||
          node?.querySelector("summary,button:not(:disabled)") ||
          addButton
        ).focus({ preventScroll: true });
      }
    }
    return {
      hasFiles: items.length > 0,
      blocked: oversized || items.some((entry) => needsAttention(entry, vision)),
    };
  }

  addButton.addEventListener("click", () => {
    if (canAdd()) {
      chooser = { key: getKey(), visualModel: supportsImage() };
      picker.click();
    }
  });
  picker.addEventListener("change", () => {
    // 选择器打开后可能切走会话；旧草稿沿用打开时的模型能力。
    const key = chooser?.key ?? getKey();
    const visualModel = key === getKey() ? supportsImage() : chooser?.visualModel;
    chooser = undefined;
    if (canAdd() && key != null) add(picker.files, key, visualModel);
    picker.value = "";
  });
  picker.addEventListener("cancel", () => {
    chooser = undefined;
  });
  const hasFiles = (event) =>
    Array.from(event.dataTransfer?.types || []).includes("Files");
  dropArea.addEventListener("dragenter", (event) => {
    if (hasFiles(event)) {
      event.preventDefault();
      dragging++;
      form.classList.add("file-dragging");
    }
  });
  dropArea.addEventListener("dragover", (event) => {
    if (hasFiles(event)) event.preventDefault();
  });
  dropArea.addEventListener("dragleave", (event) => {
    if (hasFiles(event) && --dragging <= 0) {
      dragging = 0;
      form.classList.remove("file-dragging");
    }
  });
  dropArea.addEventListener("drop", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragging = 0;
    form.classList.remove("file-dragging");
    if (canAdd()) add(event.dataTransfer.files, getKey());
  });
  form.addEventListener("paste", (event) => {
    const files = Array.from(event.clipboardData?.files || []);
    if (!files.length) return;
    event.preventDefault();
    if (canAdd()) add(files, getKey());
  });
  return {
    refresh,
    snapshot() {
      const key = getKey(),
        items = forKey(key);
      const vision = supportsImage();
      return {
        key,
        hasFiles: items.length > 0,
        blocked: tooLarge(items) || items.some((entry) => needsAttention(entry, vision)),
        hasOriginals: vision && originalUsage(items).count > 0,
        items: items.map((entry) => ({
          id: entry.id,
          material: entry.material,
          edit: entry.edit,
        })),
        attachments: items.filter((entry) => entry.material).map((entry) => materialForSend(entry, vision)),
      };
    },
    consume(captured) {
      for (const { id, material, edit } of captured.items) {
        const entry = entries.get(id);
        if (entry?.key === captured.key && entry.material === material && entry.edit === edit)
          entries.delete(id);
      }
      changed();
    },
    onFailedCreate(captured, targetId) {
      for (const { id, material } of captured.items) {
        const entry = entries.get(id);
        if (entry?.key === captured.key && entry.material === material)
          entry.key = targetId;
      }
      changed();
    },
    discard(key) {
      for (const entry of forKey(key)) {
        entries.delete(entry.id);
        entry.controller.abort();
      }
      changed();
    },
  };
}
