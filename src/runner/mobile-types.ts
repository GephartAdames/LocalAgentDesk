/**
 * 统一的手机控制接口：观察、动作、结果检查与人工接管共用同一套类型。
 * 安卓与 iPhone 各自实现 MobileController，执行器只依赖本接口。
 */
export type MobilePlatform = "android" | "ios";

export type MobileLocatorStrategy =
  | "text"
  | "desc"
  | "resourceId"
  | "accessibilityId"
  | "class"
  | "xpath"
  | "testid"
  | "label"
  | "role"
  | "placeholder"
  | "css"
  | "point";

export interface MobileLocator {
  strategy: MobileLocatorStrategy;
  value: string;
  name?: string;
  exact?: boolean;
  x?: number;
  y?: number;
}

export interface MobileNode {
  id?: string;
  text: string;
  desc: string;
  type: string;
  resourceId?: string;
  accessibilityId?: string;
  visible: boolean;
  enabled: boolean;
  focused?: boolean;
  bounds?: { x: number; y: number; width: number; height: number };
}

export interface MobilePageState {
  platform: MobilePlatform;
  deviceId: string;
  app?: string;
  activity?: string;
  bundle?: string;
  title?: string;
  raw: string;
}

export interface MobileObservation {
  at: number;
  source: "tree" | "screenshot" | "mixed";
  nodes: MobileNode[];
  pageState: MobilePageState;
  screenshotPath?: string;
  screenshotBase64?: string;
  /** 控件树读不到时，可由识别器或模型补充的屏幕文本。 */
  screenText: string;
}

export interface MobileTypeOptions {
  locator?: MobileLocator;
  /** 输入后是否立刻回读校验；中文默认建议开启。 */
  verify?: boolean;
}

export interface MobileSwipe {
  from: { x: number; y: number };
  to: { x: number; y: number };
  durationMs?: number;
}

export interface MobileController {
  readonly platform: MobilePlatform;
  readonly deviceId: string;
  observe(): Promise<MobileObservation>;
  tap(locator: MobileLocator): Promise<void>;
  type(text: string, options?: MobileTypeOptions): Promise<void>;
  swipe(gesture: MobileSwipe): Promise<void>;
  back(): Promise<void>;
  screenshot(path?: string): Promise<{ path?: string; base64: string }>;
  close?(): Promise<void>;
}

export interface MobileSessionOptions {
  platform: MobilePlatform;
  deviceId: string;
  miniProgramName?: string;
  entryMode?: "manual" | "auto";
  accountHint?: string;
  evidenceDir?: string;
  /** 测试或自定义识别时可注入。 */
  recognizeText?: (screenshotBase64: string) => Promise<string>;
  appiumUrl?: string;
  androidMcp?: { command: string; args: string[]; cwd?: string; env?: Record<string, string> };
}

export function observationText(observation: MobileObservation): string {
  const fromNodes = observation.nodes
    .flatMap((node) => [node.text, node.desc])
    .map((item) => item.trim())
    .filter(Boolean);
  return [...fromNodes, observation.screenText, observation.pageState.title ?? ""]
    .filter(Boolean)
    .join("\n");
}

export function needsImeVerification(text: string): boolean {
  return /[^\x00-\x7F]/.test(text);
}

export function locatorMatches(node: MobileNode, locator: MobileLocator): boolean {
  const expected = locator.value;
  const exact = Boolean(locator.exact);
  const includes = (actual: string) => (exact ? actual === expected : actual.includes(expected));
  switch (locator.strategy) {
    case "text":
    case "label":
      return includes(node.text) || includes(node.desc);
    case "desc":
      return includes(node.desc);
    case "resourceId":
    case "testid":
    case "css":
      return includes(node.resourceId ?? node.id ?? "");
    case "accessibilityId":
      return includes(node.accessibilityId ?? node.desc ?? "");
    case "class":
    case "role":
      return includes(node.type);
    case "placeholder":
      return includes(node.text) || includes(node.desc);
    case "xpath":
      return includes(node.id ?? "") || includes(node.resourceId ?? "");
    case "point":
      return false;
    default:
      return includes(node.text);
  }
}

export function findNode(observation: MobileObservation, locator: MobileLocator): MobileNode | undefined {
  return observation.nodes.find((node) => locatorMatches(node, locator) && node.visible !== false);
}

export function pointFromLocator(locator: MobileLocator, observation?: MobileObservation): { x: number; y: number } | undefined {
  if (locator.strategy === "point" || locator.x !== undefined || locator.y !== undefined) {
    if (typeof locator.x === "number" && typeof locator.y === "number") return { x: locator.x, y: locator.y };
    const [x, y] = locator.value.split(",").map((item) => Number(item.trim()));
    if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
  }
  if (!observation) return undefined;
  const node = findNode(observation, locator);
  if (!node?.bounds) return undefined;
  return { x: node.bounds.x + node.bounds.width / 2, y: node.bounds.y + node.bounds.height / 2 };
}
