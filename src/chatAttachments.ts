import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import type { ChatAttachmentAssets } from "./chatAttachmentAssets.js";

const execute = promisify(execFile);
const helper = fileURLToPath(new URL("../src/attachment-reader.py", import.meta.url));
export const maxAttachmentBytes = 20 * 1024 * 1024;
const MAX_MATERIAL_BYTES = 640 * 1024;
const maxText = 180_000;
const kind = z.enum(["word", "pdf", "image", "text"]);
export const attachmentFileName = z
  .string()
  .min(1)
  .max(255)
  .refine((value) => !/[\\/\p{Cc}]/u.test(value));
const imageIdentity = {
  id: z.string().regex(/^(figure|page)-[1-9]\d{0,3}$/),
  label: z.string().min(1).max(80),
  assetRef: z.uuid().optional(),
  assetBytes: z.number().int().positive().max(maxAttachmentBytes).optional(),
  modelImageIndex: z.number().int().min(1).max(8).optional(),
};
const image = z.discriminatedUnion("status", [
  z.object({ ...imageIdentity, status: z.literal("original") }).strict(),
  z
    .object({
      ...imageIdentity,
      status: z.literal("ready"),
      text: z.string().trim().min(1).max(maxText),
    })
    .strict(),
  z
    .object({ ...imageIdentity, status: z.literal("failed"), error: z.string().min(1).max(300) })
    .strict(),
]);
const material = z
  .object({
    name: attachmentFileName,
    sourceId: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    kind,
    text: z.string().max(maxText),
    tableCount: z.number().int().min(0).max(10_000),
    images: z.array(image).max(200),
  })
  .strict();
const visualInstruction = "请直接阅读随消息发送的原图，标明无法辨认的内容，勿自行调用本机 OCR。";
const storedMaterial = material.extend({ imageReading: z.literal(visualInstruction).optional() });
const kinds: Record<string, z.infer<typeof kind>> = {
  ".docx": "word",
  ".pdf": "pdf",
  ".md": "text",
  ".markdown": "text",
  ".txt": "text",
  ".png": "image",
  ".jpg": "image",
  ".jpeg": "image",
  ".webp": "image",
};
const attachmentHeader = "\n\n--- LocalAgent 附件材料 v1 / ";
const reference = (data: string) => createHash("sha256").update(data).digest("hex").slice(0, 20);
const bad = (message: string, status = 400) => Object.assign(new Error(message), { status });
let activeReaders = 0;

export async function readChatAttachment(req: IncomingMessage, url: URL, assets: ChatAttachmentAssets) {
  if ((req.headers["content-type"] ?? "").split(";")[0] !== "application/octet-stream")
    throw bad("读取附件需要上传文件内容", 415);
  if (Number(req.headers["content-length"]) > maxAttachmentBytes) throw bad("附件超过 20 MiB", 413);
  return parseLocalAttachment(url.searchParams.get("name") ?? "", req, url.searchParams.get("imageId") ?? "", undefined, assets, url.searchParams.get("images") === "original");
}

export async function parseLocalAttachment(
  fileName: string,
  sourceBytes: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  id = "",
  signal?: AbortSignal,
  assets?: ChatAttachmentAssets,
  preferOriginal = false,
) {
  signal?.throwIfAborted();
  if (preferOriginal && !assets) throw bad("原图缓存不可用，请重新读取附件。", 503);
  const parsedName = attachmentFileName.safeParse(fileName);
  if (!parsedName.success) throw bad("文件名无效");
  const fileKind = kinds[extname(fileName).toLowerCase()];
  if (!fileKind) throw bad("请选择 Word、PDF、图片或 UTF-8 文本附件", 415);
  if (id && (!imageIdentity.id.safeParse(id).success || fileKind === "text"))
    throw bad("图片编号无效");
  if (activeReaders >= 8) throw bad("还有其他附件正在读取，请稍后重试", 429);
  activeReaders++;
  try {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const part of sourceBytes) {
      signal?.throwIfAborted();
      bytes += part.length;
      if (bytes > maxAttachmentBytes) throw bad("附件超过 20 MiB", 413);
      chunks.push(Buffer.isBuffer(part) ? part : Buffer.from(part));
    }
    if (!bytes) throw bad("该附件为空");
    const data = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, bytes);
    if (fileKind === "text") {
      if (bytes > MAX_MATERIAL_BYTES) throw bad("附件文本过长，请分拆后添加", 413);
      let text;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(data);
      } catch {
        throw bad("文本附件需要 UTF-8 编码");
      }
      if (!text.trim() || text.includes("\u0000")) throw bad("未读到有效的文本内容");
      if (text.length > maxText) throw bad("附件文本过长，请分拆后添加", 413);
      return { kind: fileKind, name: fileName, tableCount: 0, text, images: [] };
    }
    const staging = await mkdtemp(join(tmpdir(), "localagent-attachment-"));
    try {
      const source = join(staging, "input");
      await writeFile(source, data, { mode: 0o600 });
      const { stdout } = await execute(
        process.platform === "darwin" ? "/usr/bin/python3" : "python3",
        [helper, fileKind, source, id, ...(assets ? ["--retain-images"] : []), ...(assets && preferOriginal ? ["--prefer-original"] : [])],
        { timeout: 180_000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8", signal },
      );
      const parsed = JSON.parse(stdout);
      if (typeof parsed.error === "string") throw bad("附件读取失败：" + parsed.error, 422);
      if (Buffer.byteLength(stdout) > MAX_MATERIAL_BYTES)
        throw bad("附件解析内容超过可发送范围，请分拆后添加", 413);
      const sourceId = assets ? createHash("sha256").update(data).digest("hex") : undefined;
      const attachAsset = async (candidate: unknown) => {
        const { assetMime, ...fields } = z.object({
          assetMime: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]).optional(),
        }).passthrough().parse(candidate);
        const picture = image.parse(fields);
        if (!assets || !sourceId || !assetMime) return picture;
        const bytes = await readFile(join(staging, picture.id + ".asset"));
        return { ...picture, ...assets.store(sourceId, fileName, picture.id, picture.label, bytes, assetMime) };
      };
      if (id) return { image: await attachAsset(parsed.image) };
      const images = [];
      for (const candidate of parsed.images) images.push(await attachAsset(candidate));
      const result = material.safeParse({ name: fileName, kind: fileKind, ...parsed, images, sourceId });
      if (!result.success) throw bad("附件解析内容超过可发送范围，请分拆后添加", 413);
      if (!result.data.text.trim() && !result.data.images.length)
        throw bad("该附件没有可读取的正文或图片", 422);
      return result.data;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  } finally {
    activeReaders--;
  }
}

export function prepareChatMessage(text: unknown, raw: unknown, includeImages: boolean, assets: ChatAttachmentAssets) {
  if (typeof text !== "string" && text !== undefined) throw bad("消息文字格式无效");
  const question = typeof text === "string" ? text.trim() : "";
  if (raw === undefined || (Array.isArray(raw) && !raw.length)) {
    if (!question) throw bad("消息不能为空");
    return { text: question, images: [] };
  }
  const checked = z.array(material).min(1).max(12).safeParse(raw);
  if (!checked.success) throw bad("附件格式无效或超过 12 个，请重新添加");
  let totalBytes = 0;
  const selected: Array<{name: string; id: string; label: string; bytes: Buffer; mimeType: string}> = [];
  const materials = checked.data.map(({ sourceId, ...a }) => {
    const images = a.images.map((item) => {
      const { assetRef, assetBytes: _assetBytes, modelImageIndex: _modelImageIndex, ...result } = item;
      if (!includeImages || !assetRef)
        return result.status === "original"
          ? { id: result.id, label: result.label, status: "failed" as const, error: "原图未选入本次消息" }
          : result;
      const { bytes, mimeType } = assets.resolve(sourceId, a.name, item.id, item.label, assetRef);
      totalBytes += bytes.length;
      if (selected.length >= 8 || totalBytes > maxAttachmentBytes)
        throw bad("一次最多发送 8 张原图、总计 20 MiB，请调整所选图片后重试。", 413);
      selected.push({ name: a.name, id: item.id, label: item.label, bytes, mimeType });
      // 切换到视觉模型时已缓存的 OCR 同样需移出本次提示，避免错误文字预先影响判读。
      return { id: item.id, label: item.label, status: "original" as const, modelImageIndex: selected.length };
    });
    const bodyText =
      a.kind === "word" ? a.text.replace(/\[图 \d+\]|[|]/gu, "").trim() : a.text.trim();
    if (!bodyText && !images.some((i) => i.status === "ready" || "modelImageIndex" in i))
      throw bad("附件「" + a.name + "」没有可发送的正文或图片文字；请重试或移除。");
    return {
      ...a, images,
      ...(images.some((i) => "modelImageIndex" in i) && { imageReading: visualInstruction }),
    };
  });
  const content = JSON.stringify(materials);
  if (Buffer.byteLength(content) > MAX_MATERIAL_BYTES)
    throw bad("本次附件内容合计超过 640 KiB，请分批发送", 413);
  const task =
    question ||
    "请阅读《" + checked.data[0].name + "》" + (checked.data.length > 1 ? "等附件。" : "。");
  return {
    text: task + attachmentHeader + reference(content) + " ---\n" + content,
    images: selected.map(({ bytes, ...image }) => ({ ...image, base64: bytes.toString("base64") })),
  };
}

/** 附件记录属于该次用户消息。只缩叠由工作台实际封装的完整材料，保留原有聊天格式。 */
export function displayChatMessage(text: string) {
  const index = text.lastIndexOf(attachmentHeader);
  if (index < 0) return { text };
  const hashStart = index + attachmentHeader.length;
  const headerEnd = hashStart + 20;
  if (text.slice(headerEnd, headerEnd + 5) !== " ---\n") return { text };
  const raw = text.slice(headerEnd + 5);
  if (reference(raw) !== text.slice(hashStart, headerEnd)) return { text };
  try {
    const materials = z.array(storedMaterial).max(12).parse(JSON.parse(raw));
    return {
      text: text.slice(0, index),
      attachments: materials.map((a) => ({ name: a.name, kind: a.kind })),
    };
  } catch {
    return { text };
  }
}
