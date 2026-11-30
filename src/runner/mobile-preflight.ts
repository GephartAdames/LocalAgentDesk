/**
 * 本机真机环境预检：只报告缺什么，不假装设备已接通。
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveAndroidAdb } from "./mobile-android-adb.js";
import type { MobilePlatform } from "./mobile-types.js";

const run = promisify(execFile);

export interface ToolCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface DeviceInfo {
  platform: MobilePlatform;
  deviceId: string;
  name?: string;
  ready: boolean;
  detail: string;
}

export interface MobilePreflight {
  ok: boolean;
  tools: ToolCheck[];
  devices: DeviceInfo[];
  missing: string[];
}

async function commandVersion(command: string, args: string[], executable = command): Promise<ToolCheck> {
  try {
    const result = await run(executable, args, { timeout: 8000 });
    const text = `${result.stdout} ${result.stderr}`.trim().split("\n")[0]?.trim() ?? "ok";
    return { name: command, ok: true, detail: text };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stderr?: string };
    const detail =
      err.code === "ENOENT"
        ? "未安装或不在 PATH 中"
        : String(err.stderr || err.message || error).trim().slice(0, 240);
    return { name: command, ok: false, detail };
  }
}

async function listAdbDevices(adb: string): Promise<DeviceInfo[]> {
  try {
    const result = await run(adb, ["devices", "-l"], { timeout: 8000 });
    const lines = result.stdout.split("\n").slice(1).map((line) => line.trim()).filter(Boolean);
    return lines.map((line) => {
      const parts = line.split(/\s+/);
      const deviceId = parts[0] ?? "";
      const ready = parts[1] === "device";
      return {
        platform: "android" as const,
        deviceId,
        ready,
        detail: line,
      };
    });
  } catch {
    return [];
  }
}

async function listIosDevices(): Promise<DeviceInfo[]> {
  try {
    const result = await run("xcrun", ["xctrace", "list", "devices"], { timeout: 12000 });
    const lines = result.stdout.split("\n");
    const devices: DeviceInfo[] = [];
    let inSimulators = false;
    for (const line of lines) {
      if (/^==.*Simulator/.test(line)) inSimulators = true;
      if (/^==.*Device/.test(line)) inSimulators = false;
      const match = line.match(/^(.*?)\s+\(([^)]+)\)\s+\(([-A-F0-9]+)\)\s*$/i);
      if (!match) continue;
      devices.push({
        platform: "ios",
        deviceId: match[3]!,
        name: match[1]!.trim(),
        ready: !inSimulators,
        detail: inSimulators ? `模拟器 ${line.trim()}` : line.trim(),
      });
    }
    return devices;
  } catch {
    return [];
  }
}

export async function preflightMobileEnvironment(): Promise<MobilePreflight> {
  const adb = resolveAndroidAdb();
  const tools = await Promise.all([
    commandVersion("adb", ["version"], adb),
    commandVersion("xcodebuild", ["-version"]),
    commandVersion("appium", ["--version"]),
    commandVersion("xcrun", ["--version"]),
  ]);
  const xcode = tools.find((item) => item.name === "xcodebuild");
  if (xcode?.ok && /command line tools/i.test(xcode.detail) && !/Xcode \d/i.test(xcode.detail)) {
    xcode.ok = false;
    xcode.detail = "当前只有 Command Line Tools，需要完整 Xcode 才能签名 WebDriverAgent";
  }
  const devices = [...(await listAdbDevices(adb)), ...(await listIosDevices())];
  const missing = tools.filter((item) => !item.ok).map((item) => `${item.name}：${item.detail}`);
  return {
    ok: tools.every((item) => item.ok),
    tools,
    devices,
    missing,
  };
}

export function formatPreflight(preflight: MobilePreflight): string {
  const toolLines = preflight.tools.map((item) => `- ${item.name}：${item.ok ? item.detail : `缺失（${item.detail}）`}`);
  const deviceLines = preflight.devices.length
    ? preflight.devices.map((item) => `- ${item.platform} ${item.deviceId}${item.name ? `（${item.name}）` : ""}：${item.ready ? "已连接" : item.detail}`)
    : ["- 尚未发现已连接的真机"];
  return ["本机真机环境：", ...toolLines, "设备：", ...deviceLines].join("\n");
}
