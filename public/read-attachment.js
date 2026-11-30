export const maxFileBytes = 20 * 1024 * 1024;

export function hasBody(material) {
  // Word 的图片占位和空表格分隔符不含可供模型读取的正文。
  const text =
    material.kind === "word"
      ? material.text.replace(/\[图 \d+\]|[|]/gu, "")
      : material.text;
  return Boolean(text.trim());
}

export async function readLocalAttachment(file, signal, imageId, preferOriginal = false) {
  const query = new URLSearchParams({ name: file.name });
  if (imageId) query.set("imageId", imageId);
  if (preferOriginal) query.set("images", "original");
  const response = await fetch("/api/attachments/read?" + query, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: file,
    signal,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok)
    throw new Error(
      data.error?.message ||
        data.error ||
        "读取失败（HTTP " + response.status + "）",
    );
  return data;
}
