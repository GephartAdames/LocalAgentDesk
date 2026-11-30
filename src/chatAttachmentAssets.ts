import { randomUUID } from "node:crypto";

const cacheBytes = 128 * 1024 * 1024;
const retentionMs = 60 * 60 * 1000;

interface Asset {
  ref: string;
  label: string;
  bytes: Buffer;
  mimeType: string;
  expiresAt: number;
  timer: NodeJS.Timeout;
}

/** Each local frontend server owns its draft images. No external path can be resolved here. */
export class ChatAttachmentAssets {
  private readonly entries = new Map<string, Asset>();
  private size = 0;

  store(sourceId: string, name: string, id: string, label: string, bytes: Buffer, mimeType: string) {
    const key = JSON.stringify([sourceId, name, id]);
    const previous = this.entries.get(key);
    const ref = previous && previous.expiresAt > Date.now() ? previous.ref : randomUUID();
    this.remove(key);
    while (this.entries.size >= 1024 || this.size + bytes.length > cacheBytes) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.remove(oldest.value);
    }
    const timer = setTimeout(() => this.remove(key), retentionMs);
    timer.unref();
    this.entries.set(key, { ref, label, bytes, mimeType, expiresAt: Date.now() + retentionMs, timer });
    this.size += bytes.length;
    return { assetRef: ref, assetBytes: bytes.length };
  }

  resolve(sourceId: string | undefined, name: string, id: string, label: string, ref: string) {
    const entry = this.entries.get(JSON.stringify([sourceId, name, id]));
    if (!entry || entry.ref !== ref || entry.label !== label || entry.expiresAt <= Date.now())
      throw Object.assign(new Error(`《${name}》的${label}原图已失效或与材料不符，请重新添加附件。`), { status: 409 });
    return entry;
  }

  private remove(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.entries.delete(key);
    this.size -= entry.bytes.length;
  }

  clear() {
    for (const key of this.entries.keys()) this.remove(key);
  }
}
