/**
 * 手机执行器工程验证：不依赖真实手机或模型。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunnerDatabase } from "../src/runner/db.js";
import { Store } from "../src/runner/store.js";
import { EvidenceWriter } from "../src/runner/evidence.js";
import { AttemptExecutor } from "../src/runner/execute.js";
import type { ExecutionContext } from "../src/runner/exec-context.js";
import { acquireDeviceLease, DeviceBusyError } from "../src/runner/mobile-lock.js";
import { preflightMobileEnvironment, formatPreflight } from "../src/runner/mobile-preflight.js";
import { buildMobileQueryCase } from "../src/runner/mobile-query-flow.js";
import { caseSchema, taskInputSchema } from "../src/runner/types.js";
import { parseEnvironment, assertAllowedTargets } from "../src/runner/runner-context.js";
import { validatePlan } from "../src/runner/validate.js";
import type { MobileController, MobileLocator, MobileObservation, MobileSwipe } from "../src/runner/mobile-types.js";

const results: Array<{ name: string; ok: boolean; detail: string }> = [];
async function check(name: string, operation: () => Promise<void> | void): Promise<void> {
  try {
    await operation();
    results.push({ name, ok: true, detail: "" });
    console.log(`  ok  ${name}`);
  } catch (error) {
    results.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) });
    console.log(`  FAIL ${name}: ${results.at(-1)!.detail}`);
  }
}

class FakeMobileController implements MobileController {
  readonly platform = "android" as const;
  readonly deviceId: string;
  actions: string[] = [];
  dropIme = false;
  typed = "";
  private title = "小程序首页";
  private visible = ["搜索", "推荐", "首页"];

  constructor(deviceId = "emulator-5554") {
    this.deviceId = deviceId;
  }

  private shot(): MobileObservation {
    const nodes = this.visible.map((text, index) => ({
      text,
      desc: text,
      type: "TextView",
      visible: true,
      enabled: true,
      bounds: { x: 20, y: 80 + index * 60, width: 200, height: 40 },
    }));
    return {
      at: Date.now(),
      source: "tree",
      nodes,
      pageState: { platform: "android", deviceId: this.deviceId, app: "com.tencent.mm", title: this.title, raw: this.visible.join(",") },
      screenText: this.visible.join("\n"),
      screenshotBase64: Buffer.from("fake-png").toString("base64"),
    };
  }

  async observe(): Promise<MobileObservation> {
    this.actions.push("observe");
    return this.shot();
  }
  async tap(locator: MobileLocator): Promise<void> {
    this.actions.push(`tap:${locator.value}`);
    if (locator.value.includes("搜索")) {
      this.title = "搜索页";
      this.visible = ["搜索", "输入框"];
      if (this.typed) this.visible.push(this.typed);
    } else if (this.typed && locator.value.includes(this.typed)) {
      this.title = "详情页";
      this.visible = [this.typed, "库存充足", "立即购买"];
    }
  }
  async type(text: string): Promise<void> {
    this.actions.push(`type:${text}`);
    if (this.dropIme) return;
    this.typed = text;
    if (!this.visible.includes(text)) this.visible.push(text);
  }
  async swipe(_gesture: MobileSwipe): Promise<void> {
    this.actions.push("swipe");
  }
  async back(): Promise<void> {
    this.actions.push("back");
  }
  async screenshot(): Promise<{ path?: string; base64: string }> {
    this.actions.push("screenshot");
    return { base64: Buffer.from("fake-png").toString("base64") };
  }
}

function context(root: string, taskId = "task_mobile"): ExecutionContext {
  const evidence = new EvidenceWriter(join(root, "evidence"), taskId);
  return {
    taskId,
    attemptId: "att_1",
    caseKey: "mobile_query_android",
    environment: {
      id: "env_1",
      baseUrl: "",
      apiBaseUrl: "",
      platform: "android",
      deviceId: "emulator-5554",
      miniProgramName: "演示商城",
      entryMode: "manual",
      auth: { type: "none" },
    },
    account: { id: "acc_1", username: "wxuser", password: "", role: "user" },
    vars: {},
    signal: new AbortController().signal,
    evidence,
    recordEvidence: async (input) => `ev_${input.kind}`,
    onStep: () => undefined,
    requestHuman: async () => "ok",
    assertAllowedUrl: () => undefined,
    beginWrite: () => ({ idempotencyKey: "k" }),
    finishWrite: () => undefined,
  };
}

const TEMP: string[] = [];
async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "runner-mobile-"));
  TEMP.push(dir);
  return dir;
}

async function main(): Promise<void> {
  await check("手机环境允许没有 HTTP 地址", () => {
    const parsed = parseEnvironment({
      name: "android-phone",
      platform: "android",
      deviceId: "ABCD1234",
      miniProgramName: "演示商城",
      entryMode: "manual",
    });
    assert.equal(parsed.baseUrl, "");
    assert.equal(parsed.platform, "android");
    assert.equal(parsed.deviceId, "ABCD1234");
  });

  await check("网页环境仍然要求 HTTP 地址", () => {
    assert.throws(() => parseEnvironment({ name: "web", baseUrl: "" }), /HTTP/);
  });

  await check("无 HTTP 地址的环境不允许发网请求", () => {
    assert.throws(() => assertAllowedTargets("http://example.com", [], { baseUrl: "", apiBaseUrl: "" }), /未配置 HTTP/);
  });

  await check("查询用例模板需要明确预期文案，且符合 schema", () => {
    assert.throws(() => buildMobileQueryCase({ miniProgramName: "", searchText: "a", expectedText: "b", platform: "android" }), /不能编造/);
    const testCase = buildMobileQueryCase({
      miniProgramName: "演示商城",
      searchText: "保温杯",
      expectedText: "库存充足",
      platform: "android",
      ruleKeys: ["R-query"],
    });
    assert.equal(testCase.type, "mobile");
    assert.equal(caseSchema.parse(testCase).assertions[0]?.target, "screenText");
  });

  await check("计划校验接受 mobile 执行器", () => {
    const testCase = buildMobileQueryCase({
      miniProgramName: "演示商城",
      searchText: "保温杯",
      expectedText: "库存充足",
      platform: "android",
      ruleKeys: ["R1"],
    });
    const result = validatePlan(
      {
        goal_summary: "查询",
        coverage: [{ id: "C1", statement: "能搜到商品", rule_keys: ["R1"] }],
        cases: [testCase],
      },
      [{ rule_key: "R1", status: "confirmed" }],
      { executors: ["mobile"], allowedWrites: false },
    );
    assert.equal(result.ok, true, result.issues.map((item) => item.issue).join("; "));
  });

  await check("设备租约同一时间只能被一个任务占用", async () => {
    const root = await tempRoot();
    const db = await openRunnerDatabase(join(root, "runner.db"));
    const store = new Store(db, "worker-A");
    const env = store.createEnvironment({
      name: "phone",
      baseUrl: "",
      apiBaseUrl: "",
      healthPath: "",
      appVersion: "",
      browser: "none",
      platform: "android",
      deviceId: "DEV1",
    });
    const input = taskInputSchema.parse({
      title: "t",
      goal: "g",
      environmentId: env,
      materialTexts: [{ name: "req.md", content: "查询商品" }],
      executors: ["mobile"],
    });
    const taskA = store.createTask({ taskInput: input, snapshot: { environment: { deviceId: "DEV1" } }, snapshotHash: "h", budget: input.budget });
    const taskB = store.createTask({ taskInput: input, snapshot: { environment: { deviceId: "DEV1" } }, snapshotHash: "h", budget: input.budget });
    acquireDeviceLease(store, { platform: "android", deviceId: "DEV1", taskId: taskA });
    assert.throws(() => acquireDeviceLease(store, { platform: "android", deviceId: "DEV1", taskId: taskB }), DeviceBusyError);
  });

  await check("动作后会重新观察，中文输入未回显则失败", async () => {
    const root = await tempRoot();
    const fake = new FakeMobileController();
    fake.dropIme = true;
    const executor = new AttemptExecutor({
      store: new Store(await openRunnerDatabase(join(root, "runner.db")), "w"),
      context: context(root),
      testCase: {
        case_key: "ime",
        title: "中文输入",
        purpose: "",
        rule_keys: ["R1"],
        type: "mobile",
        preconditions: [],
        data: {},
        steps: [{ id: "s1", action: "type", text: "保温杯" }],
        assertions: [],
        cleanup: [],
        human_points: [],
      },
      resumeStepIndex: 0,
      browserExecutable: "",
      evidenceRoot: join(root, "evidence"),
      mobileController: fake,
      persistProgress: () => undefined,
      controlState: () => ({ pause: false, cancel: false }),
    });
    const result = await executor.run();
    await executor.dispose({ downloadTrace: false });
    assert.equal(result.status, "failed");
    assert.match(result.failureReason, /未回显/);
    assert.ok(fake.actions.includes("observe"));
  });

  await check("假控制器能跑通查询路径，并执行用例级断言", async () => {
    const root = await tempRoot();
    const fake = new FakeMobileController();
    const testCase = buildMobileQueryCase({
      miniProgramName: "演示商城",
      searchText: "保温杯",
      expectedText: "库存充足",
      platform: "android",
      ruleKeys: ["R1"],
    });
    const ctx = context(root);
    const outcomes: string[] = [];
    ctx.onStep = (outcome) => outcomes.push(`${outcome.action}:${outcome.status}`);
    const executor = new AttemptExecutor({
      store: new Store(await openRunnerDatabase(join(root, "runner.db")), "w"),
      context: ctx,
      testCase,
      resumeStepIndex: 0,
      browserExecutable: "",
      evidenceRoot: join(root, "evidence"),
      mobileController: fake,
      persistProgress: () => undefined,
      controlState: () => ({ pause: false, cancel: false }),
    });
    const result = await executor.run();
    await executor.dispose({ downloadTrace: false });
    assert.equal(result.status, "passed", result.failureReason);
    assert.ok(fake.actions.filter((item) => item === "observe").length >= 3);
    assert.ok(outcomes.includes("tap:passed"));
    assert.ok(ctx.vars["mobile.pageState"]);
  });

  await check("用例级断言未在步骤中覆盖时会真正执行并失败", async () => {
    const root = await tempRoot();
    const fake = new FakeMobileController();
    const executor = new AttemptExecutor({
      store: new Store(await openRunnerDatabase(join(root, "runner.db")), "w"),
      context: context(root),
      testCase: {
        case_key: "case_assert",
        title: "顶层断言",
        purpose: "",
        rule_keys: ["R1"],
        type: "mobile",
        preconditions: [],
        data: {},
        steps: [{ id: "s1", action: "observe" }],
        assertions: [{ target: "screenText", contains: "绝不存在的文案", rule_keys: ["R1"] }],
        cleanup: [],
        human_points: [],
      },
      resumeStepIndex: 0,
      browserExecutable: "",
      evidenceRoot: join(root, "evidence"),
      mobileController: fake,
      persistProgress: () => undefined,
      controlState: () => ({ pause: false, cancel: false }),
    });
    const result = await executor.run();
    await executor.dispose({ downloadTrace: false });
    assert.equal(result.status, "failed");
    assert.match(result.failureReason, /用例级断言失败/);
  });

  await check("缺少查询输入时不会编造验收通过", () => {
    assert.throws(
      () =>
        buildMobileQueryCase({
          miniProgramName: "演示商城",
          searchText: "保温杯",
          expectedText: "   ",
          platform: "ios",
        }),
      /预期文案/,
    );
  });

  await check("预检只报告缺口，不抛成安装动作", async () => {
    const preflight = await preflightMobileEnvironment();
    const text = formatPreflight(preflight);
    assert.ok(Array.isArray(preflight.tools));
    assert.match(text, /本机真机环境/);
  });

  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  for (const dir of TEMP) await rm(dir, { recursive: true, force: true });
  if (failed.length) process.exitCode = 1;
}

await main();
