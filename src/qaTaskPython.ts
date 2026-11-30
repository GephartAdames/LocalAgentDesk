import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { maxQaReplyLength } from "./qaTurnDeadline.js";

// 只授权系统解释器加载自身、标准库与单个冻结源码。脚本、文档、回执均不接受写操作。
const profile = `(version 1)
(deny default)
(import "dyld-support.sb")
(allow file-read* file-map-executable (subpath (param "STDLIB")) (subpath "/usr/lib"))
(allow file-read* (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random")
  (literal (param "SCRIPT")))`;

// 脚本读取、回合目录和资源限制由控制器管理。解释器就绪才开启业务 stdout，并让用户程序获得 EOF stdin。
// taskpolicy 必须直接设置最终解释器的内存限额。额外的启动进程再 exec Python 会丢失该限额。
// -I -S 启动时仅加载系统代码；Seatbelt 安装成功且限额设置完成后才允许加载本轮源码。
const bootstrap = `import ctypes, os, resource, runpy, sys
script, stdlib, policy = sys.argv[1:]
ptr = ctypes.c_char_p
seatbelt = ctypes.CDLL("/usr/lib/libsandbox.1.dylib").sandbox_init_with_parameters
seatbelt.argtypes = [ptr, ctypes.c_uint64, ctypes.POINTER(ptr), ctypes.POINTER(ptr)]
parameters = (ptr * 5)(b"STDLIB", os.fsencode(stdlib), b"SCRIPT", os.fsencode(script), None)
error = ptr()
if seatbelt(policy.encode("utf-8"), 0, parameters, ctypes.byref(error)) != 0:
    raise SystemExit("系统沙箱未就绪")
for kind, ceiling in ((resource.RLIMIT_CPU, 8), (resource.RLIMIT_NPROC, 0), (resource.RLIMIT_FSIZE, 0),
                      (resource.RLIMIT_CORE, 0), (resource.RLIMIT_NOFILE, 32)):
    resource.setrlimit(kind, (ceiling, ceiling))
sys.argv = [script]
os.write(1, b"R")
if sys.stdin.buffer.read(1) != b"R":
    raise SystemExit(1)
runpy.run_path(script, run_name="__main__")`;

async function systemPython() {
  if (process.platform !== "darwin") throw new Error("当前平台没有可用的 macOS 隔离 Python 执行器。");
  await access("/usr/sbin/taskpolicy", constants.X_OK).catch(() => {
    throw new Error("本机缺少系统资源限制工具，无法隔离运行 Python。");
  });
  const developerRoots = ["/Library/Developer/CommandLineTools", "/Applications/Xcode.app/Contents/Developer"];
  for (const root of developerRoots) {
    try {
      const binary = await realpath(join(root, "usr/bin/python3"));
      const framework = dirname(dirname(binary));
      if (!framework.startsWith(root + "/Library/Frameworks/Python3.framework/Versions/")) continue;
      const python = await realpath(join(framework, "Resources/Python.app/Contents/MacOS/Python"));
      if (!python.startsWith(framework + "/")) continue;
      await access(python, constants.X_OK);
      return { python, stdlib: join(framework, "lib") };
    } catch {
      // 另一套 Apple 官方工具链也可提供解释器。
    }
  }
  throw new Error("未找到 Apple 开发工具中的 Python，无法隔离运行本次脚本。");
}

interface PythonRun {
  workspace: string;
  revision: number;
  source: string;
  signal: AbortSignal;
  onCommand?: (command: string) => void;
  onOutput: (stream: "stdout" | "stderr", chunk: string) => void;
}

export async function runTaskPython({ workspace, revision, source, signal, onCommand, onOutput }: PythonRun) {
  signal.throwIfAborted();
  if (!Number.isSafeInteger(revision) || revision < 1 || !source.trim() || source.length > maxQaReplyLength)
    throw new Error("本次脚本的修订或源码无效。");
  const { python, stdlib } = await systemPython();
  const relative = `execution-r${revision}/main.py`;
  const script = join(await realpath(workspace), relative);
  const cwd = dirname(script);
  await mkdir(cwd, { mode: 0o700 });
  await writeFile(script, source, { mode: 0o400, flag: "wx" });
  signal.throwIfAborted();
  const command = `Python -I -S -B -u · ${relative}（macOS 沙箱）`;
  const child = spawn("/usr/sbin/taskpolicy", [
    "-m", "128", python, "-I", "-S", "-B", "-u", "-c", bootstrap, script, stdlib, profile,
  ], { cwd, env: { LANG: "en_US.UTF-8" }, stdio: ["pipe", "pipe", "pipe"] });
  const output = { stdout: "", stderr: "" };
  let ready = false;
  let size = 0;
  let stopped: Error | undefined;
  function stop(error: unknown) {
    stopped ??= error instanceof Error ? error : new Error(String(error));
    child.kill("SIGKILL");
  }
  const cancel = () => stop(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  const timeout = setTimeout(() => stop(new Error("Python 运行超过 10 秒，已停止。")), 10_000);
  try {
    return await new Promise<{ command: string; exitCode: number; stdout: string; stderr: string }>((resolve, reject) => {
      child.once("error", stop);
      child.stdin.on("error", stop);
      for (const stream of ["stdout", "stderr"] as const) {
        child[stream].setEncoding("utf8").on("data", (chunk: string) => {
          if (stopped) return;
          try {
            if (!ready && stream === "stdout") {
              if (chunk !== "R") throw new Error("隔离 Python 未完成启动核对。");
              ready = true;
              onCommand?.(command);
              child.stdin.end("R");
              return;
            }
            size += Buffer.byteLength(chunk);
            if (size > 32 * 1024) throw new Error("Python 输出超过 32 KiB 上限，已停止。");
            output[stream] += chunk;
            if (ready) onOutput(stream, chunk);
          } catch (error) {
            stop(error);
          }
        });
      }
      child.once("close", (exitCode, termSignal) => {
        if (stopped) reject(stopped);
        else if (!ready) reject(new Error("本机隔离 Python 启动失败，脚本未运行。"));
        else if (exitCode === null) reject(new Error(`Python 运行被系统终止（${termSignal}，配置的内存限额为 128 MiB）。`));
        else resolve({ command, exitCode, ...output });
      });
    });
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", cancel);
  }
}
