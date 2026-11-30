import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { ChatAttachmentAssets } from "./chatAttachmentAssets.js";
import { maxAttachmentBytes, parseLocalAttachment } from "./chatAttachments.js";
import type { GraphImageRead, GraphRunOptions, GraphTurnState } from "./localGraphTypes.js";
import { scoped } from "./localGraphWorkspace.js";

const mimes: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".png": "image/png",
};
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export function isGraphImage(path: string) {
  return Object.hasOwn(mimes, extname(path).toLowerCase());
}

async function imageFile(workspace: string, path: string) {
  // Only accept the selected root or its canonical name. An external symlink pointing
  // back into the workspace must not present itself as a different authorised source.
  const canonicalRoot = await realpath(workspace);
  const raw = resolve(workspace, path);
  const candidate =
    process.platform === "darwin" && /^\/(var|tmp)\//.test(raw) ? "/private" + raw : raw;
  const rel = [
    [resolve(workspace), raw],
    [canonicalRoot, candidate],
  ]
    .map(([root, target]) => relative(root!, target!))
    .find((part) => !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep));
  if (rel === undefined) throw Error("图片位于工作区之外。");
  const file = await scoped(canonicalRoot, rel);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || !info.size || info.size > maxAttachmentBytes)
      throw Error("只可读取 20 MiB 以内的非空普通图片文件。");
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw Error("图片在读取过程中发生变化。");
      offset += bytesRead;
    }
    if ((await scoped(canonicalRoot, rel)) !== file) throw Error("图片路径已变化。");
    const current = await stat(file);
    if (
      current.dev !== info.dev ||
      current.ino !== info.ino ||
      current.size !== info.size ||
      current.ctimeMs !== info.ctimeMs
    )
      throw Error("图片在读取过程中发生变化。");
    return { file, bytes, sha256: digest(bytes) };
  } finally {
    await handle.close();
  }
}

export async function prepareGraphImage(
  path: string,
  turn: GraphTurnState,
  options: GraphRunOptions,
): Promise<GraphImageRead> {
  const { file, bytes, sha256 } = await imageFile(options.workspace, path);
  if (options.supportsImage) {
    const start = turn.messages.findLastIndex((m) => m.role === "user" && !m.internal);
    const active = turn.messages.slice(Math.max(0, start)).flatMap((m) => m.images ?? []);
    const queued = (turn.queuedImages ?? []).map((item) => item.image);
    const prior = [...active, ...queued];
    if (
      prior.length >= 8 ||
      prior.reduce((total, img) => total + Buffer.byteLength(img.base64, "base64"), bytes.length) >
        maxAttachmentBytes
    )
      throw Error("本轮最多发送 8 张原图，图片总计最多 20 MiB。");
  }
  return {
    file,
    sha256,
    byteLength: bytes.length,
    mode: options.supportsImage ? "original" : "ocr",
    modelLabel: options.modelLabel,
  };
}

export async function readGraphImage(plan: GraphImageRead, id: string, options: GraphRunOptions) {
  if (
    (plan.mode === "original") !== (options.supportsImage === true) ||
    plan.modelLabel !== options.modelLabel
  )
    throw Error("当前模型与准备读取图片时不同，请重新发起读取。");
  const { bytes, sha256, file } = await imageFile(options.workspace, plan.file);
  if (file !== plan.file || sha256 !== plan.sha256 || bytes.length !== plan.byteLength)
    throw Error("图片文件已变化，请重新选择文件并确认。");
  const name = basename(file);
  const assets = plan.mode === "original" ? new ChatAttachmentAssets() : undefined;
  try {
    const parsed = await parseLocalAttachment(name, [bytes], "", options.signal, assets, !!assets);
    if (!("images" in parsed)) throw Error("无法读取图片。");
    const row = parsed.images[0];
    if (assets) {
      if (row?.status !== "original" || !row.assetRef)
        throw Error(row?.status === "failed" ? row.error : "无法取得原图，请检查图片文件。");
      const source = assets.resolve(parsed.sourceId, name, row.id, row.label, row.assetRef);
      if (source.mimeType !== mimes[extname(name).toLowerCase()])
        throw Error("原图格式与文件名不一致。");
      return {
        text: "已取得经你批准的原图 " + name + "，等待本组工具处理完成。",
        original: {
          file: plan.file,
          modelLabel: plan.modelLabel,
          image: { id, mimeType: source.mimeType, base64: source.bytes.toString("base64") },
        },
      };
    }
    if (row?.status !== "ready")
      throw Error("本机 OCR 未能识别可读文字。" + (row?.status === "failed" ? row.error : ""));
    return { text: "本机 OCR 识读结果（" + name + "）\n" + row.text };
  } finally {
    assets?.clear();
  }
}
