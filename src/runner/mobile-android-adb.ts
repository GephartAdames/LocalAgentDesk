import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** Finder 启动的桌面应用可能没有继承 Android Studio 或 Homebrew 的 PATH。 */
export function resolveAndroidAdb(): string {
  const tool = process.platform === "win32" ? "adb.exe" : "adb";
  const sdkRoots = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT];
  if (process.platform === "darwin") sdkRoots.push(join(homedir(), "Library", "Android", "sdk"));
  if (process.platform === "linux") sdkRoots.push(join(homedir(), "Android", "Sdk"));
  if (process.platform === "win32" && process.env.LOCALAPPDATA) sdkRoots.push(join(process.env.LOCALAPPDATA, "Android", "Sdk"));
  const directories = [
    ...(process.env.PATH ?? "").split(delimiter).filter(Boolean),
    ...sdkRoots.filter((root): root is string => Boolean(root)).map(root => join(root, "platform-tools")),
  ];
  if (process.platform === "darwin") directories.push("/opt/homebrew/bin", "/usr/local/bin");
  for (const directory of directories) {
    const path = join(directory, tool);
    try { accessSync(path, constants.X_OK); return path; } catch { /* 尝试下一个已安装位置。 */ }
  }
  return tool;
}

function decodeAttribute(value: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return value.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (original, key: string) => {
    if (key in named) return named[key]!;
    const point = key.startsWith("#x") ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return point <= 0x10ffff ? String.fromCodePoint(point) : original;
  });
}

function describeHierarchy(xml: string) {
  if (!/<hierarchy\b/.test(xml) || !/<\/hierarchy>/.test(xml)) throw new Error("Android 控件树不可用");
  const elements = [];
  for (const node of xml.matchAll(/<node\b((?:"[^"]*"|[^">])*)>/g)) {
    const fields = Object.fromEntries(
      [...node[1]!.matchAll(/([\w:-]+)="([^"]*)"/g)].map(([, key, value]) => [key!, decodeAttribute(value!)]),
    );
    elements.push({
      text: fields.text, contentDescription: fields["content-desc"], resourceId: fields["resource-id"],
      className: fields.class, focused: fields.focused === "true", enabled: fields.enabled !== "false",
      visible: fields["visible-to-user"] !== "false", bounds: fields.bounds,
    });
  }
  return { elements };
}

function coordinate(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error("Android 手势参数无效");
  return String(Math.round(value));
}

/** adb shell 会再次拼接参数交给设备 shell 解析，输入内容须作为单个字面值传递。 */
function remoteLiteral(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export class AndroidAdbClient {
  private readonly executable = resolveAndroidAdb();

  constructor(private readonly serial: string) {
    if (!serial.trim()) throw new Error("请先选择 Android 设备");
  }

  private async run(args: string[]): Promise<Buffer> {
    try {
      const { stdout } = await execute(this.executable, ["-s", this.serial, ...args], {
        encoding: "buffer", timeout: 30_000, maxBuffer: 32 * 1024 * 1024,
      });
      return stdout;
    } catch (cause) {
      const error = cause as NodeJS.ErrnoException & { stderr?: Buffer; killed?: boolean };
      if (error.code === "ENOENT") throw new Error("未找到 adb，请安装 Android SDK Platform Tools 并将 adb 加入 PATH。");
      if (error.killed) throw new Error("ADB 超时，请检查设备连接和 USB 调试授权。");
      // execFile 的 message 会回显完整参数；输入框中的文本不应出现在任务错误里。
      if (args[1] === "input" && args[2] === "text") throw new Error("ADB 输入失败，请检查设备、键盘字符支持或转人工输入。");
      throw new Error("ADB 执行失败：" + (error.stderr?.toString().trim().slice(0, 400) || String(error.code)));
    }
  }

  private async describe() {
    const temporary = "/data/local/tmp/localagent-ui-" + randomUUID() + ".xml";
    try {
      await this.run(["shell", "uiautomator", "dump", temporary]);
      const contents = await this.run(["exec-out", "cat", temporary]);
      return describeHierarchy(contents.toString("utf8"));
    } finally {
      await this.run(["shell", "rm", "-f", temporary]);
    }
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    switch (name) {
      case "android_ui_describe":
        return this.describe();
      case "android_ui_status": {
        const window = (await this.run(["shell", "dumpsys", "window", "windows"])).toString("utf8");
        const focus = window.match(/mCurrentFocus=[^\n]*?\s([\w.]+)\/([\w.$]+)/);
        return { applicationId: focus?.[1], activity: focus?.[2] };
      }
      case "android_screenshot": {
        const image = await this.run(["exec-out", "screencap", "-p"]);
        if (!image.subarray(0, pngSignature.length).equals(pngSignature)) throw new Error("Android 截图未返回 PNG");
        return { imageBase64: image.toString("base64") };
      }
      case "android_ui_tap":
        await this.run(["shell", "input", "tap", coordinate(args.x), coordinate(args.y)]);
        break;
      case "android_ui_swipe":
        await this.run(["shell", "input", "swipe", ...[args.x1, args.y1, args.x2, args.y2, args.durationMs ?? 300].map(coordinate)]);
        break;
      case "android_ui_type_text": {
        const text = args.text;
        if (typeof text !== "string" || text.includes("\0") || text.length > 1000) throw new Error("Android 输入文本无效或超过 1000 字符");
        // Android 将同一参数中的 %s 自动替换成空格。把字面 %s 分开输入，保留原文。
        for (const fragment of text.split(/(?<=%)(?=s)/)) {
          if (fragment) await this.run(["shell", "input", "text", remoteLiteral(fragment)]);
        }
        break;
      }
      case "android_ui_keyevent":
        if (args.key !== "BACK") throw new Error("未知的 Android 按键");
        await this.run(["shell", "input", "keyevent", "KEYCODE_BACK"]);
        break;
      default:
        throw new Error("未知的 Android 设备操作：" + name);
    }
  }
}
