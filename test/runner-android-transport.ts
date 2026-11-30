import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { preflightMobileEnvironment } from "../src/runner/mobile-preflight.js";
import { createMobileController } from "../src/runner/mobile-factory.js";

const root = await mkdtemp(join(tmpdir(), "localagent-android-"));
const log = join(root, "adb.jsonl");
const serial = "emulator-isolated";
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2lEAAAAASUVORK5CYII=";
const original = { ...process.env };
const entries = async () => (await readFile(log, "utf8")).trim().split("\n").map((line: string) => JSON.parse(line) as string[]);

try {
  const adb = join(root, "adb");
  await writeFile(adb, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.TEST_ANDROID_LOG, JSON.stringify(args) + "\\n");
if (args.join(" ") === "version") { console.log("Android Debug Bridge fixture"); process.exit(0); }
if (args.join(" ") === "devices -l") { console.log("List of devices attached\\nemulator-isolated  device product:fixture"); process.exit(0); }
if (args[0] !== "-s" || args[1] !== "emulator-isolated") process.exit(1);
const [mode, command, ...tail] = args.slice(2);
if (process.env.TEST_ANDROID_OFFLINE) { process.stderr.write("device offline"); process.exit(1); }
if (mode === "exec-out" && command === "screencap") {
  process.stdout.write(process.env.TEST_ANDROID_BAD_IMAGE ? "not a screenshot" : Buffer.from("${png}", "base64"));
} else if (mode === "shell" && command === "uiautomator") {
  if (process.env.TEST_ANDROID_NO_TREE) { process.stderr.write("idle timeout"); process.exit(1); }
} else if (mode === "exec-out" && command === "cat") {
  process.stdout.write('<hierarchy rotation="0"><node text="名称 &amp; 编号&#x31;" class="android.view.View" content-desc="标题" resource-id="fixture:title" bounds="[10,20][30,60]" focused="true" /></hierarchy>');
} else if (mode === "shell" && command === "dumpsys") {
  process.stdout.write("  mCurrentFocus=Window{123 u0 com.example/.HomeActivity}");
} else if (!(mode === "shell" && ["rm", "input"].includes(command))) { process.exit(1); }
`);
  await chmod(adb, 0o700);
  process.env.PATH = root + delimiter + original.PATH;
  process.env.TEST_ANDROID_LOG = log;
  delete process.env.LOCAL_AGENT_ANDROID_MCP;
  const controller = createMobileController({ platform: "android", deviceId: serial, recognizeText: async (image) => { assert.equal(image, png); return "截图文字"; } });
  const observation = await controller.observe();
  assert.equal(observation.source, "tree");
  assert.equal(observation.nodes[0]?.text, "名称 & 编号1");
  assert.equal(observation.nodes[0]?.focused, true);
  assert.equal(observation.pageState.app, "com.example");
  assert.equal(observation.pageState.activity, ".HomeActivity");
  await controller.tap({ strategy: "resourceId", value: "fixture:title" });
  await controller.type("O'Brien & Co. 100%s");
  await controller.swipe({ from: { x: 10, y: 21.2 }, to: { x: 3, y: 4 }, durationMs: 140 });
  await controller.back();
  const path = join(root, "evidence", "capture.png");
  const result = await controller.screenshot(path);
  assert.equal(result.path, path);
  assert.deepEqual(await readFile(path), Buffer.from(png, "base64"));
  const commands = (await entries()).map((args) => { assert.deepEqual(args.slice(0, 2), ["-s", serial]); return args.slice(2); });
  assert(commands.some((args) => args.join(" ") === "shell input tap 20 40"));
  assert(commands.some((args) => args.join(" ") === "shell input swipe 10 21 3 4 140"));
  assert(commands.some((args) => args.join(" ") === "shell input keyevent KEYCODE_BACK"));
  assert.deepEqual(commands.filter((args) => args[2] === "text").map((args) => args[3]), ["'O'\\''Brien & Co. 100%'", "'s'"]);
  await assert.rejects(controller.type("没有回显"), /未回显/);
  process.env.TEST_ANDROID_NO_TREE = "1";
  const fallback = await controller.observe();
  assert.equal(fallback.source, "screenshot"); assert.equal(fallback.screenText, "截图文字");
  delete process.env.TEST_ANDROID_NO_TREE;
  const all = await entries();
  const dumpPaths = all.filter((args) => args[3] === "uiautomator").map((args) => args.at(-1));
  const removed = all.filter((args) => args[3] === "rm").map((args) => args.at(-1));
  assert.equal(new Set(dumpPaths).size, dumpPaths.length);
  assert.deepEqual(removed, dumpPaths);
  process.env.TEST_ANDROID_BAD_IMAGE = "1";
  await assert.rejects(controller.screenshot(), /未返回 PNG/);
  delete process.env.TEST_ANDROID_BAD_IMAGE;
  process.env.TEST_ANDROID_OFFLINE = "1";
  await assert.rejects(controller.back(), /device offline/);
  delete process.env.TEST_ANDROID_OFFLINE;
  await controller.close?.();
  assert.throws(() => createMobileController({ platform: "android", deviceId: " " }), /选择 Android 设备/);

  const mcp = join(root, "mcp.cjs");
  await writeFile(mcp, `const reader = require("node:readline").createInterface({input:process.stdin});
reader.on("line", line => {
  const msg=JSON.parse(line); if (!msg.id) return;
  if (msg.method === "initialize") { console.log(JSON.stringify({jsonrpc:"2.0",id:msg.id,result:{}})); return; }
  if (msg.params?.name!=="android_screenshot" || msg.params.arguments.serial!=="emulator-isolated") process.exit(1);
  console.log(JSON.stringify({jsonrpc:"2.0",id:msg.id,result:{content:[{type:"image",mimeType:"image/png",data:"${png}"}]}}));
});`);
  const externalName = "fixture-android-mcp";
  await writeFile(join(root, externalName), '#!/bin/sh\nexec node "$(dirname "$0")/mcp.cjs" "$@"\n', { mode: 0o700 });
  process.env.LOCAL_AGENT_ANDROID_MCP = externalName;
  const beforeMcp = await entries();
  const external = createMobileController({ platform: "android", deviceId: serial });
  try { assert.equal((await external.screenshot()).base64, png); }
  finally { await external.close?.(); }
  assert.deepEqual(await entries(), beforeMcp);
  const sdk = join(root, "test-sdk");
  const toolPath = join(root, "test-tools");
  await mkdir(join(sdk, "platform-tools"), { recursive: true });
  await symlink(adb, join(sdk, "platform-tools", "adb"));
  await mkdir(toolPath);
  await symlink(process.execPath, join(toolPath, "node"));
  process.env.ANDROID_HOME = sdk;
  process.env.PATH = toolPath;
  const preflight = await preflightMobileEnvironment();
  assert.equal(preflight.tools.find(tool => tool.name === "adb")?.ok, true);
  assert.deepEqual(preflight.devices.filter(device => device.platform === "android").map(device => device.deviceId), [serial]);
  delete process.env.LOCAL_AGENT_ANDROID_MCP;
  const sdkDevice = createMobileController({ platform: "android", deviceId: serial });
  assert.equal((await sdkDevice.screenshot()).base64, png);
  console.log("PASS SDK-only adb path used by preflight and device");
  console.log("PASS Android default ADB device binding, UI hierarchy, screenshot, text, tap/swipe/back, cleanup and error paths; explicit stdio MCP");
} finally {
  for (const key of ["PATH", "ANDROID_HOME", "TEST_ANDROID_LOG", "TEST_ANDROID_OFFLINE", "TEST_ANDROID_NO_TREE", "TEST_ANDROID_BAD_IMAGE", "LOCAL_AGENT_ANDROID_MCP"]) {
    if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
  }
  await rm(root, { recursive: true, force: true });
}
