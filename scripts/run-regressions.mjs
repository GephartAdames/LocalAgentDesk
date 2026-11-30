// Local fixtures exercise real workbench, filesystem, browser and local processes.
// Live model, Codex account and device runs have separate explicitly configured entry points.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("..", import.meta.url));
const scripts = [
  "test:e2e",
  "test:protocol",
  "test:workbench-shell",
  "test:chat-supervision",
  "test:qa-loop",
  "test:runner",
  "test:runner:faults",
  "test:runner:mobile",
];
const fixtures = [
  "agent-registry-e2e",
  "auxiliary-review-receipt",
  "browser-attachment-drafts-e2e",
  "browser-collaboration-e2e",
  "browser-runner-codex-review-e2e",
  "browser-workspace-menu-e2e",
  "chat-attachments-e2e",
  "codex-desktop-profile-e2e",
  "codex-review-channel-e2e",
  "collaboration-board-e2e",
  "collaboration-dispatch-e2e",
  "runner-codex-review-e2e",
  "startup-identity-e2e",
  "workspace-inspector-e2e",
];
const suites = [
  ...scripts.map((name) => ({ name, args: [name] })),
  {name:"model settings", args:["test:models:e2e"]},
  ...fixtures.map((name) => ({ name, args: ["exec", "tsx", "test/" + name + ".ts"] })),
];
const failures = [];
for (const { name, args } of suites) {
  console.log("\n" + name);
  const env = { ...process.env };
  delete env.LOCAL_AGENT_CHAT_RUNTIME;
  const subprocess = spawn("pnpm", args, {
    cwd,
    stdio: "inherit",
    env,
  });
  const code = await new Promise((resolve, reject) => {
    subprocess.once("error", reject);
    subprocess.once("close", (code) => resolve(code ?? 1));
  });
  if (code !== 0) failures.push(name);
}
console.log("\n" + (suites.length - failures.length) + "/" + suites.length + " 本机回归套件通过");
if (failures.length) {
  console.error("失败套件：" + failures.join("、"));
  process.exitCode = 1;
}
