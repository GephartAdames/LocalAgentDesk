import { z } from "zod";
import type { CollaborationBoard } from "./collaborationBoard.js";

const id = z.string().min(1).max(256);
const dispatch = z
  .object({
    requestId: id,
    previewHash: z.string().regex(/^[0-9a-f]{64}$/),
    approved: z.literal(true),
    note: z.string().max(1000).default(""),
  })
  .strict();

export async function collaborationRoute(
  board: CollaborationBoard,
  method: string,
  url: URL,
  body: Record<string, unknown>,
) {
  const path = url.pathname.slice("/api/collaboration".length);
  if (path === "" && method === "GET") return board.list();
  const retired = () => Object.assign(new Error("旧桌面观察已归档，可查看已保存的记录。"), { status: 410 });
  if ((path === "/sessions" && method === "GET") || (path === "/desktop" && method === "POST"))
    throw retired();
  const match =
    /^\/(runner|desktop)\/([\w.-]{1,160})(?:\/(dispatch|capture|live|activity|open-thread))?$/.exec(
      path,
    );
  if (match) {
    const kind = match[1] as "runner" | "desktop";
    const itemId = match[2];
    if (kind === "desktop" && method === "GET" && match[3] === "activity")
      return board.activity(itemId);
    if (method === "GET" && !match[3]) return board.detail(kind, itemId);
    if (kind === "desktop") throw retired();
    if (method === "POST" && match[3] === "dispatch")
      return board.dispatch(kind, itemId, dispatch.parse(body));
    if (method === "POST" && match[3] === "open-thread") {
      const { requestId } = z.object({ requestId: id }).strict().parse(body);
      return board.openReviewThread(kind, itemId, requestId);
    }
  }
  throw Object.assign(new Error("协作接口不存在"), { status: 404 });
}
