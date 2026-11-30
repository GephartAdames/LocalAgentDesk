/**
 * iPhone 控制器：通过本机 Appium / WebDriverAgent 的公开 HTTP 接口操作真机。
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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

interface AppiumElement { ELEMENT?: string; "element-6066-11e4-a52e-4f735466cecf"?: string }

export class IosAppiumController implements MobileController {
  readonly platform = "ios" as const;
  readonly deviceId: string;
  private readonly baseUrl: string;
  private readonly recognizeText?: MobileSessionOptions["recognizeText"];
  private readonly evidenceDir?: string;
  private readonly bundleId: string;
  private sessionId = "";

  constructor(options: MobileSessionOptions & { bundleId?: string }) {
    this.deviceId = options.deviceId;
    this.baseUrl = (options.appiumUrl ?? process.env.LOCAL_AGENT_APPIUM_URL ?? "http://127.0.0.1:4723").replace(/\/+$/, "");
    this.recognizeText = options.recognizeText;
    this.evidenceDir = options.evidenceDir;
    this.bundleId = options.bundleId ?? process.env.LOCAL_AGENT_IOS_BUNDLE ?? "com.tencent.xin";
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    let payload: unknown = {};
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      payload = { raw: text };
    }
    if (!response.ok) {
      throw new Error(`Appium ${method} ${path} 失败：HTTP ${response.status} ${text.slice(0, 300)}`);
    }
    const record = payload as { value?: T; error?: string; message?: string };
    if (record.error || (record as { status?: number }).status) {
      throw new Error(String(record.message ?? record.error ?? text.slice(0, 300)));
    }
    return (record.value ?? payload) as T;
  }

  async ensureSession(): Promise<void> {
    if (this.sessionId) return;
    const value = await this.request<{ sessionId?: string } | Record<string, unknown>>("POST", "/session", {
      capabilities: {
        alwaysMatch: {
          platformName: "iOS",
          "appium:automationName": "XCUITest",
          "appium:udid": this.deviceId,
          "appium:bundleId": this.bundleId,
          "appium:noReset": true,
          "appium:newCommandTimeout": 120,
        },
        firstMatch: [{}],
      },
    });
    const record = value as Record<string, unknown>;
    const sessionId = String(record.sessionId ?? record.SESSIONID ?? "");
    // W3C 可能把 sessionId 放在响应顶层，这里再兜底解析一次。
    this.sessionId = sessionId || (await this.extractSessionId(record));
    if (!this.sessionId) throw new Error("Appium 未返回 sessionId，请确认本机已启动 Appium 且 WDA 已签名安装");
  }

  private extractSessionId(record: Record<string, unknown>): string {
    return String(record.sessionId ?? "");
  }

  private elementId(element: AppiumElement): string {
    return element["element-6066-11e4-a52e-4f735466cecf"] ?? element.ELEMENT ?? "";
  }

  private using(locator: MobileLocator): { using: string; value: string } {
    switch (locator.strategy) {
      case "accessibilityId":
      case "testid":
        return { using: "accessibility id", value: locator.value };
      case "xpath":
        return { using: "xpath", value: locator.value };
      case "class":
      case "role":
        return { using: "class name", value: locator.value };
      case "desc":
      case "label":
      case "text":
        return { using: "xpath", value: `//*[@label=${jsonAttr(locator.value)} or @name=${jsonAttr(locator.value)} or @value=${jsonAttr(locator.value)}]` };
      default:
        return { using: "accessibility id", value: locator.value };
    }
  }

  async observe(): Promise<MobileObservation> {
    await this.ensureSession();
    let source = "";
    try {
      source = String(await this.request("GET", `/session/${this.sessionId}/source`));
    } catch (error) {
      source = error instanceof Error ? error.message : String(error);
    }
    const nodes = nodesFromXml(typeof source === "string" ? source : JSON.stringify(source));
    const shot = await this.screenshot();
    let screenText = "";
    if (!nodes.length && this.recognizeText && shot.base64) {
      screenText = await this.recognizeText(shot.base64);
    }
    return {
      at: Date.now(),
      source: nodes.length ? "tree" : "screenshot",
      nodes,
      pageState: {
        platform: "ios",
        deviceId: this.deviceId,
        bundle: this.bundleId,
        raw: typeof source === "string" ? source.slice(0, 2000) : "",
      },
      screenshotPath: shot.path,
      screenshotBase64: shot.base64,
      screenText,
    };
  }

  async tap(locator: MobileLocator): Promise<void> {
    await this.ensureSession();
    if (locator.strategy === "point" || locator.x != null) {
      const observation = await this.observe();
      const point = pointFromLocator(locator, observation);
      if (!point) throw new Error(`无法解析点击坐标：${locator.value}`);
      await this.request("POST", `/session/${this.sessionId}/actions`, {
        actions: [
          {
            type: "pointer",
            id: "finger1",
            parameters: { pointerType: "touch" },
            actions: [
              { type: "pointerMove", duration: 0, x: point.x, y: point.y },
              { type: "pointerDown", button: 0 },
              { type: "pause", duration: 80 },
              { type: "pointerUp", button: 0 },
            ],
          },
        ],
      });
      return;
    }
    const element = await this.request<AppiumElement>("POST", `/session/${this.sessionId}/element`, this.using(locator));
    const id = this.elementId(element);
    if (!id) throw new Error(`找不到控件：${locator.strategy}=${locator.value}`);
    await this.request("POST", `/session/${this.sessionId}/element/${id}/click`, {});
  }

  async type(text: string, options?: MobileTypeOptions): Promise<void> {
    await this.ensureSession();
    if (options?.locator) await this.tap(options.locator);
    await this.request("POST", `/session/${this.sessionId}/keys`, { text, value: text.split("") });
    const shouldVerify = options?.verify ?? needsImeVerification(text);
    if (!shouldVerify) return;
    const after = await this.observe();
    if (observationText(after).includes(text)) return;
    throw new Error(`中文或非常规输入未回显：未能在当前页面读到「${text}」。请检查输入法，或转人工接管`);
  }

  async swipe(gesture: MobileSwipe): Promise<void> {
    await this.ensureSession();
    const duration = gesture.durationMs ?? 400;
    await this.request("POST", `/session/${this.sessionId}/actions`, {
      actions: [
        {
          type: "pointer",
          id: "finger1",
          parameters: { pointerType: "touch" },
          actions: [
            { type: "pointerMove", duration: 0, x: gesture.from.x, y: gesture.from.y },
            { type: "pointerDown", button: 0 },
            { type: "pointerMove", duration, x: gesture.to.x, y: gesture.to.y },
            { type: "pointerUp", button: 0 },
          ],
        },
      ],
    });
  }

  async back(): Promise<void> {
    await this.ensureSession();
    await this.request("POST", `/session/${this.sessionId}/back`, {});
  }

  async screenshot(path?: string): Promise<{ path?: string; base64: string }> {
    await this.ensureSession();
    const value = await this.request<string>("GET", `/session/${this.sessionId}/screenshot`);
    const base64 = typeof value === "string" ? value : String((value as { value?: string }) ?? "");
    const output = path ?? (this.evidenceDir ? join(this.evidenceDir, `ios-${Date.now()}.png`) : undefined);
    if (output && base64) {
      await mkdir(dirname(output), { recursive: true, mode: 0o700 });
      await writeFile(output, Buffer.from(base64, "base64"), { mode: 0o600 });
    }
    return { path: output, base64 };
  }

  async close(): Promise<void> {
    if (!this.sessionId) return;
    const id = this.sessionId;
    this.sessionId = "";
    await this.request("DELETE", `/session/${id}`).catch(() => undefined);
  }
}

function jsonAttr(value: string): string {
  return JSON.stringify(value);
}

function nodesFromXml(xml: string): MobileNode[] {
  const nodes: MobileNode[] = [];
  for (const match of xml.matchAll(/<([A-Za-z0-9.]+)([^>]*)>/g)) {
    const attrs = attributes(match[2] ?? "");
    if (!attrs.label && !attrs.name && !attrs.value && !attrs.type) continue;
    const [left, top, width, height] = (attrs.x != null
      ? [attrs.x, attrs.y, attrs.width, attrs.height]
      : ["", "", "", ""]
    ).map((item) => Number(item ?? 0));
    nodes.push({
      text: String(attrs.label ?? attrs.value ?? attrs.name ?? ""),
      desc: String(attrs.name ?? attrs.label ?? ""),
      type: String(attrs.type ?? match[1] ?? ""),
      accessibilityId: attrs.name,
      visible: attrs.visible !== "false",
      enabled: attrs.enabled !== "false",
      bounds: Number.isFinite(left) ? { x: left, y: top, width, height } : undefined,
    });
  }
  return nodes;
}

function attributes(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const match of raw.matchAll(/([A-Za-z_]+)="([^"]*)"/g)) {
    result[match[1]!] = match[2]!;
  }
  return result;
}
