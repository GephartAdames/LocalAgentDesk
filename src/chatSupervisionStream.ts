import type { ServerResponse } from "node:http";
import type { ChatSupervisionEvent } from "./chatSupervision.js";

export interface ChatSupervisionFeed {
  events(sessionId: string): ChatSupervisionEvent[];
  subscribe(sessionId: string, listener: () => void): () => void;
}

/** Replies contain a bounded session snapshot. Slow clients receive the newest snapshot on drain. */
export function streamChatSupervision(
  feed: ChatSupervisionFeed,
  sessionId: string,
  res: ServerResponse,
  clients: Set<ServerResponse>,
) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-store",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  let dirty = true;
  const flush = () => {
    scheduled = undefined;
    if (!dirty || res.destroyed || res.writableEnded || res.writableNeedDrain) return;
    dirty = false;
    const snapshot = { sessionId, events: feed.events(sessionId) };
    res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
  };
  const stop = feed.subscribe(sessionId, () => {
    dirty = true;
    if (!scheduled) scheduled = setTimeout(flush, 40);
  });
  clients.add(res);
  res.on("drain", flush);
  const heartbeat = setInterval(() => {
    if (!res.writableNeedDrain) res.write(": heartbeat\n\n");
  }, 15_000);
  res.on("close", () => {
    clearTimeout(scheduled);
    clearInterval(heartbeat);
    stop();
    clients.delete(res);
  });
  flush();
}
