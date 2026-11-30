import type { IncomingMessage } from "node:http";
import { maxQaDocumentBytes } from "./qaLoopDocument.js";

// 另给文件名、标题和 multipart 边界留空间，解析前按真实流量限制整份请求。
const maxUploadBytes = maxQaDocumentBytes + 48 * 1024;
const tooLarge = () => Object.assign(new Error("需求文档上传超过 20 MiB 限制"), { status: 413 });

export async function readQaUpload(req: IncomingMessage) {
  if (Number(req.headers["content-length"]) > maxUploadBytes) throw tooLarge();
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxUploadBytes) {
      req.resume();
      throw tooLarge();
    }
    chunks.push(chunk);
  }
  let form: FormData;
  try {
    form = await new Response(Buffer.concat(chunks, size), {
      headers: { "content-type": req.headers["content-type"]! },
    }).formData();
  } catch {
    throw Object.assign(new Error("需求文档上传格式无效"), { status: 400 });
  }
  const title = form.get("title");
  const requestId = form.get("requestId");
  const file = form.get("document");
  // 旧页面可能仍附带固定字段，统一交给创建入口校验。其余输入只能有一份原件。
  const instruction = form.get("instruction");
  const legacyMode = form.get("mode");
  const executorRuntime = form.get("executorRuntime");
  if (
    Array.from(form.keys()).length !== 3 + Number(legacyMode !== null) + Number(instruction !== null) + Number(executorRuntime !== null) ||
    (instruction !== null && typeof instruction !== "string") ||
    typeof title !== "string" || typeof requestId !== "string" || !(file instanceof File)
  )
    throw Object.assign(new Error("上传须包含任务名称、请求标识及一份需求文件"), { status: 400 });
  if (file.size > maxQaDocumentBytes) throw tooLarge();
  return {
    fields: { title, requestId, ...(instruction !== null && { instruction }), ...(legacyMode !== null && { mode: legacyMode }),
      ...(executorRuntime !== null && { executorRuntime }) },
    document: { name: file.name, bytes: Buffer.from(await file.arrayBuffer()) },
  };
}
