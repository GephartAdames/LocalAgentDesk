import type { MobileController, MobilePlatform, MobileSessionOptions } from "./mobile-types.js";
import { AndroidMcpController } from "./mobile-android-mcp.js";
import { IosAppiumController } from "./mobile-ios-appium.js";

export function createMobileController(options: MobileSessionOptions): MobileController {
  if (options.platform === "android") return new AndroidMcpController(options);
  if (options.platform === "ios") return new IosAppiumController(options);
  throw new Error(`不支持的手机平台：${String((options as { platform?: string }).platform)}`);
}

export function parseMobilePlatform(value: string | undefined): MobilePlatform {
  if (value === "android" || value === "ios") return value;
  throw new Error(`环境需要标明 platform 为 android 或 ios，收到：${value ?? "(空)"}`);
}
