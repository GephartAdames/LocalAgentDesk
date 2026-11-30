// Local Agent Desk — Electron 主进程。
// 职责：拉起本地后端（entry.ts）→ 等待健康 → 打开应用窗口 → 退出时清理自己启动的后端。
// 与旧脚本壳相同的行为契约：后端健康则复用不重启；只有本壳启动的后端会被清理；
// 关闭窗口即整体退出（用户明确要求的行为，不做 macOS 常驻）。
const { app, BrowserWindow, dialog } = require("electron");
const { spawn } = require("node:child_process");
const { appendFileSync, existsSync, mkdirSync, realpathSync } = require("node:fs");
const { join, resolve } = require("node:path");
const http = require("node:http");
const net = require("node:net");

// __dirname = <bundle>/Contents/Resources/app；INSTALL_DIR = .app 的父目录。
const INSTALL_DIR = resolve(__dirname, "..", "..", "..", "..");
const runtimeLink = join(INSTALL_DIR, "runtime", "current");
const TOOLS_BIN = join(INSTALL_DIR, ".tools", "bin");
const DATA_DIR = process.env.LOCAL_AGENT_DATA_DIR || join(INSTALL_DIR, ".data");
const FRONTEND_PORT = Number(process.env.LOCAL_AGENT_PORT || 4317);
if (!Number.isInteger(FRONTEND_PORT) || FRONTEND_PORT < 1 || FRONTEND_PORT > 65535) throw new Error("无效的本地工作台端口");
const URL_BASE = `http://127.0.0.1:${FRONTEND_PORT}`;
const LOG_DIR = join(DATA_DIR, "logs");
const DEBUG_LOG = join(LOG_DIR, "app-shell-debug.log");

let backend = null;
let cleaned = false;
let quitting = false;
let win = null;

function log(line) {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    appendFileSync(DEBUG_LOG, `${line}\n`);
  } catch {
    /* 日志失败不影响主流程 */
  }
}

function healthy() {
  return new Promise((resolve) => {
    const req = http.get(`${URL_BASE}/healthz`, { timeout: 2000 }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => {
        try {
          const info = JSON.parse(body);
          resolve(res.statusCode === 200 && info.ok === true && info.product === "localagent"
            && info.backend === "langgraph" && info.runtimePolicy === "langgraph-only");
        } catch { resolve(false); }
      });
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

function portOccupied() {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(true));
    probe.once("listening", () => probe.close(() => resolve(false)));
    probe.listen(FRONTEND_PORT, "127.0.0.1");
  });
}

function startBackend() {
  mkdirSync(LOG_DIR, { recursive: true });
  const node = join(TOOLS_BIN, "node");
  // 运行 esbuild 预打包产物：启动路径完全绕开 tsx。tsx 包装进程存在间歇性长时间
  // 挂起（实测 5 分钟+）才拉起 runner，会让「后端未就绪」看起来像产品缺陷。
  const runtime = realpathSync(runtimeLink);
  const entry = join(runtime, "dist", "entry-bundle.mjs");
  log(`start ${new Date().toISOString()} electron main`);
  if (!existsSync(node) || !existsSync(entry)) {
    log(`fail ${new Date().toISOString()}: 工具链或后端产物缺失 node=${existsSync(node)} entry=${existsSync(entry)}`);
    fail(
      "本地后端产物缺失",
      `未找到 ${entry}\n请重新安装 LocalAgent 桌面运行包。`,
    );
    return;
  }
  backend = spawn(node, [entry], {
    cwd: runtime,
    env: {
      ...process.env,
      PATH: `${TOOLS_BIN}:${process.env.PATH || ""}`,
      LOCAL_AGENT_DATA_DIR: DATA_DIR,
    },
    stdio: ["ignore", "ignore", "ignore"],
  });
  backend.on("exit", (code, signal) => {
    log(`backend exit ${new Date().toISOString()} code=${code} signal=${signal}`);
    if (backend) backend.exitHandled = true;
  });
}

async function waitHealthy(seconds = 60) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (await healthy()) return true;
    // 后端启动即崩时不要再等满时限
    if (backend && backend.exitCode !== null) return false;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

function cleanupBackend() {
  if (cleaned) return Promise.resolve();
  cleaned = true;
  log(`cleanup enter ${new Date().toISOString()}`);
  if (!backend || backend.exitCode !== null || backend.exitHandled) {
    log(`cleanup done ${new Date().toISOString()} (无可清理后端)`);
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        backend.kill("SIGKILL");
      } catch {
        /* 已退出 */
      }
      resolve();
    }, 5000);
    backend.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      backend.kill("SIGTERM");
    } catch {
      /* 已退出 */
    }
  });
}

function fail(message, detail) {
  log(`fail ${new Date().toISOString()}: ${message} ${detail || ""}`);
  dialog
    .showMessageBox({ type: "error", title: "Local Agent Desk", message, detail: detail || "", buttons: ["好"] })
    .catch(() => {})
    .then(() => app.exit(1));
}

const gotLock = app.requestSingleInstanceLock();

if (!gotLock) {
  app.quit();
} else {
  app.setName("Local Agent Desk");
  app.on("second-instance", () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.whenReady().then(async () => {
    try {
      if (!existsSync(join(TOOLS_BIN, "node")) || !existsSync(runtimeLink)) {
        fail("未找到桌面运行包，请确认 LocalAgentDesk.app 与同目录的 runtime、.tools 都已安装。");
        return;
      }
      if (!(await healthy())) {
        if (await portOccupied()) {
          fail(
            `前端端口 ${FRONTEND_PORT} 已被其他程序占用`,
            "请结束占用该端口的程序后重试。",
          );
          return;
        }
        startBackend();
        const ready = await waitHealthy(60);
        if (!ready) {
          fail(
            "本地工作台后端未能在期限内就绪",
            `详见 ${join(LOG_DIR, "app-launcher.log")} 与 ${join(LOG_DIR, "server.log")}`,
          );
          return;
        }
      }
      log(`backend ready ${new Date().toISOString()}`);
      win = new BrowserWindow({
        width: 1280,
        height: 820,
        minWidth: 640,
        minHeight: 480,
        // 前端自绘 38px 标题栏（含会话名），系统只保留红黄绿灯。
        titleBarStyle: "hiddenInset",
        trafficLightPosition: { x: 18, y: 12 },
        backgroundColor: "#f6f1ea",
        title: "Local Agent Desk",
        show: false,
      });
      // show:false 下 Chromium 有时不会为首帧触发 ready-to-show（窗口一直不出现），
      // 因此 did-finish-load 与超时都要兜底显示，保证窗口一定会出现。
      let shown = false;
      const showWindow = () => {
        if (shown || !win || win.isDestroyed()) return;
        shown = true;
        win.show();
        log(`window shown ${new Date().toISOString()}`);
      };
      win.once("ready-to-show", showWindow);
      win.webContents.on("did-finish-load", () => {
        log(`window loaded ${new Date().toISOString()}`);
        showWindow();
      });
      setTimeout(showWindow, 4000);
      win.on("closed", () => {
        win = null;
        // 用户明确要求：关闭窗口即整体退出并清理。
        app.quit();
      });
      await win.loadURL(`${URL_BASE}/`);
    } catch (error) {
      fail("启动失败", error instanceof Error ? error.message : String(error));
    }
  });

  app.on("before-quit", (event) => {
    if (cleaned || quitting) return;
    quitting = true;
    event.preventDefault();
    cleanupBackend().then(() => {
      log(`quit ${new Date().toISOString()}`);
      app.exit(0);
    });
  });

  app.on("window-all-closed", () => {
    app.quit();
  });

  // 终端/launchd 发来的 TERM 也要走清理路径
  process.on("SIGTERM", () => {
    if (!quitting) app.quit();
  });
  process.on("SIGINT", () => {
    if (!quitting) app.quit();
  });
}
