/**
 * 安卓设备控制器。默认使用本机 ADB，显式配置的 stdio MCP 提供相同的设备操作。
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AndroidAdbClient } from "./mobile-android-adb.js";
import type {
  MobileController,
  MobileLocator,
  MobileNode,
  MobileObservation,
  MobileSessionOptions,
  MobileSwipe,
  MobileTypeOptions,
} from "./mobile-types.js";
import { needsImeVerification, observationText, pointFromLocator } from "./mobile-types.js";

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string };
}

function configuredMcpLaunch(): MobileSessionOptions["androidMcp"] {
  const configured = process.env.LOCAL_AGENT_ANDROID_MCP?.trim();
  if (!configured) return undefined;
  const [command, ...args] = configured.split(/\s+/);
  return { command: command!, args };
}

export class AndroidMcpClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private buffer = "";
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

  constructor(private readonly launch: { command: string; args: string[]; cwd?: string; env?: Record<string, string> }) {}

  async start(): Promise<void> {
    if (this.child) return;
    const child = spawn(this.launch.command, this.launch.args, {
      cwd: this.launch.cwd,
      env: { ...process.env, ...(this.launch.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onData(chunk));
    child.stderr.setEncoding("utf8");
    // 必须排空 stderr，否则日志把管道写满后 MCP 会假死。
    child.stderr.on("data", () => {});
    const fail = (error: Error) => {
      for (const item of this.pending.values()) item.reject(error);
      this.pending.clear();
    };
    child.on("error", (error) => fail(error));
    child.on("exit", (code) => {
      this.child = null;
      fail(new Error(`Android MCP 进程已退出（code=${code ?? "null"}）`));
    });
    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "local-agent-runner", version: "1" },
    });
    this.notify("notifications/initialized", {});
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    if (!this.child) await this.start();
    const result = (await this.request("tools/call", { name, arguments: args })) as {
      content?: Array<{ type?: string; text?: string; data?: string; mimeType?: string }>;
      isError?: boolean;
      structuredContent?: unknown;
    };
    if (result?.isError) {
      const text = (result.content ?? []).map((item) => item.text ?? "").join("\n");
      throw new Error(text || `MCP 工具 ${name} 失败`);
    }
    if (result?.structuredContent !== undefined) return result.structuredContent;
    const text = (result.content ?? []).filter((item) => item.type === "text").map((item) => item.text ?? "").join("\n");
    const image = (result.content ?? []).find((item) => item.type === "image" && item.data);
    if (image?.data) {
      return { ...asRecord(text ? safeJson(text) : {}), imageBase64: image.data, mimeType: image.mimeType ?? "image/png" };
    }
    return text ? safeJson(text) : result;
  }

  async close(): Promise<void> {
    const child = this.child;
    this.child = null;
    for (const item of this.pending.values()) item.reject(new Error("Android MCP 已关闭"));
    this.pending.clear();
    if (!child) return;
    child.kill("SIGTERM");
  }

  private notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  private request(method: string, params: unknown, timeoutMs = 60_000): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new Error(`Android MCP 请求超时：${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  private send(message: JsonRpcMessage): void {
    if (!this.child?.stdin.writable) throw new Error("Android MCP 尚未启动");
    // 官方 @modelcontextprotocol/server 的 stdio 传输使用换行分隔 JSON，不是 Content-Length 帧。
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    while (true) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline).replace(/\r$/, "").trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line || /^Content-Length:/i.test(line)) continue;
      try {
        const message = JSON.parse(line) as JsonRpcMessage;
        if (typeof message.id === "number" && this.pending.has(message.id)) {
          const pending = this.pending.get(message.id)!;
          this.pending.delete(message.id);
          if (message.error) pending.reject(new Error(message.error.message ?? "MCP 错误"));
          else pending.resolve(message.result);
        }
      } catch {
        /* 忽略非 JSON 行，继续读后续数据。 */
      }
    }
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function nodesFromDescribe(payload: unknown): MobileNode[] {
  const root = payload as Record<string, unknown>;
  const list = (root.elements ?? root.nodes ?? root.tree ?? root) as unknown;
  const collected: MobileNode[] = [];
  const visit = (item: unknown): void => {
    if (Array.isArray(item)) {
      item.forEach(visit);
      return;
    }
    if (!item || typeof item !== "object") return;
    const node = item as Record<string, unknown>;
    const bounds = parseBounds(node.bounds ?? node.rect);
    collected.push({
      id: node.id != null ? String(node.id) : undefined,
      text: String(node.text ?? node.label ?? ""),
      desc: String(node.contentDescription ?? node.desc ?? node.contentDesc ?? ""),
      type: String(node.class ?? node.className ?? node.type ?? ""),
      resourceId: node.resourceId != null ? String(node.resourceId) : node.resId != null ? String(node.resId) : undefined,
      accessibilityId: node.accessibilityId != null ? String(node.accessibilityId) : undefined,
      visible: node.visible !== false && node.displayed !== false,
      enabled: node.enabled !== false,
      focused: Boolean(node.focused),
      bounds,
    });
    visit(node.children ?? node.nodes ?? node.elements);
  };
  visit(list);
  return collected;
}

function parseBounds(value: unknown): MobileNode["bounds"] | undefined {
  if (!value) return undefined;
  if (typeof value === "string") {
    const match = value.match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
    if (!match) return undefined;
    const left = Number(match[1]);
    const top = Number(match[2]);
    const right = Number(match[3]);
    const bottom = Number(match[4]);
    return { x: left, y: top, width: right - left, height: bottom - top };
  }
  if (typeof value === "object") {
    const rect = value as Record<string, number>;
    if (rect.x != null && rect.y != null) {
      return { x: Number(rect.x), y: Number(rect.y), width: Number(rect.width ?? rect.w ?? 0), height: Number(rect.height ?? rect.h ?? 0) };
    }
  }
  return undefined;
}

export class AndroidMcpController implements MobileController {
  readonly platform = "android" as const;
  readonly deviceId: string;
  private readonly client: AndroidMcpClient | AndroidAdbClient;
  private readonly recognizeText?: MobileSessionOptions["recognizeText"];
  private readonly evidenceDir?: string;

  constructor(options: MobileSessionOptions) {
    this.deviceId = options.deviceId;
    this.recognizeText = options.recognizeText;
    this.evidenceDir = options.evidenceDir;
    const launch = options.androidMcp ?? configuredMcpLaunch();
    this.client = launch ? new AndroidMcpClient(launch) : new AndroidAdbClient(this.deviceId);
  }

  private target(): Record<string, unknown> {
    return { serial: this.deviceId };
  }

  async observe(): Promise<MobileObservation> {
    let nodes: MobileNode[] = [];
    let treeError = "";
    try {
      const described = await this.client.callTool("android_ui_describe", this.target());
      nodes = nodesFromDescribe(described);
    } catch (error) {
      treeError = error instanceof Error ? error.message : String(error);
    }
    const shot = await this.screenshot();
    let screenText = "";
    if (!nodes.length && this.recognizeText && shot.base64) {
      screenText = await this.recognizeText(shot.base64);
    }
    const page = asRecord(await this.client.callTool("android_ui_status", {}).catch(() => ({})));
    return {
      at: Date.now(),
      source: nodes.length ? "tree" : "screenshot",
      nodes,
      pageState: {
        platform: "android",
        deviceId: this.deviceId,
        app: page.applicationId != null ? String(page.applicationId) : undefined,
        activity: page.activity != null ? String(page.activity) : undefined,
        raw: treeError || JSON.stringify(page).slice(0, 1000),
      },
      screenshotPath: shot.path,
      screenshotBase64: shot.base64,
      screenText,
    };
  }

  async tap(locator: MobileLocator): Promise<void> {
    const observation = await this.observe();
    const point = pointFromLocator(locator, observation);
    if (!point) throw new Error(`找不到可点击控件：${locator.strategy}=${locator.value}`);
    await this.client.callTool("android_ui_tap", { ...this.target(), x: point.x, y: point.y });
  }

  async type(text: string, options?: MobileTypeOptions): Promise<void> {
    if (options?.locator) {
      await this.tap(options.locator);
    }
    await this.client.callTool("android_ui_type_text", { ...this.target(), text });
    const shouldVerify = options?.verify ?? needsImeVerification(text);
    if (!shouldVerify) return;
    const after = await this.observe();
    if (observationText(after).includes(text)) return;
    throw new Error(`中文或非常规输入未回显：未能在当前页面读到「${text}」。请检查输入法，或转人工接管`);
  }

  async swipe(gesture: MobileSwipe): Promise<void> {
    await this.client.callTool("android_ui_swipe", {
      ...this.target(),
      x1: gesture.from.x,
      y1: gesture.from.y,
      x2: gesture.to.x,
      y2: gesture.to.y,
      durationMs: gesture.durationMs,
    });
  }

  async back(): Promise<void> {
    await this.client.callTool("android_ui_keyevent", { ...this.target(), key: "BACK" });
  }

  async screenshot(path?: string): Promise<{ path?: string; base64: string }> {
    const result = asRecord(await this.client.callTool("android_screenshot", { ...this.target(), ...(path ? { path } : {}) }));
    const base64 = String(result.imageBase64 ?? result.data ?? result.base64 ?? "");
    const output = path ?? (this.evidenceDir ? join(this.evidenceDir, `android-${Date.now()}.png`) : undefined);
    if (output && base64) {
      await mkdir(dirname(output), { recursive: true, mode: 0o700 });
      await writeFile(output, Buffer.from(base64, "base64"), { mode: 0o600 });
    }
    if (!base64 && result.path) return { path: String(result.path), base64: "" };
    return { path: output ?? (result.path != null ? String(result.path) : undefined), base64 };
  }

  async close(): Promise<void> {
    if (this.client instanceof AndroidMcpClient) await this.client.close();
  }
}
