import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTaskPython } from "../src/qaTaskPython.js";

const workspace = await mkdtemp(join(tmpdir(), "localagent-python-"));
const signal = new AbortController().signal;
const timeline: string[] = [];
const run = (revision: number, source: string, overrides: Partial<Parameters<typeof runTaskPython>[0]> = {}) =>
  runTaskPython({ workspace, revision, source, signal,
    onCommand: () => timeline.push("command"),
    onOutput: (stream, chunk) => timeline.push(stream + ":" + chunk),
    ...overrides,
  });
try {
  if (process.platform !== "darwin") {
    await assert.rejects(run(1, "print(1)"), /macOS/);
    console.log("PASS 当前平台缺少 macOS 执行器时明确停止");
  } else {
    const sentinel = join(workspace, "sibling.txt");
    await writeFile(sentinel, "untouched");
    const code = 'import sys\nprint("你好")\nprint("诊断信息", file=sys.stderr)\nsys.exit(7)\n';
    const result = await run(1, code);
    assert.equal(result.exitCode, 7);
    assert.equal(result.stdout, "你好\n");
    assert.equal(result.stderr, "诊断信息\n");
    assert.equal(timeline[0], "command");
    assert.equal(await readFile(join(workspace, "execution-r1/main.py"), "utf8"), code);
    await assert.rejects(run(1, "print(123)"), /EEXIST/);

    const isolation = `import os, socket, subprocess
def check(name, operation):
    try:
        operation()
    except PermissionError:
        print(name, "denied")
    except BlockingIOError:
        if name != "subprocess":
            raise
        print(name, "denied")
    else:
        raise RuntimeError(name + " unexpectedly succeeded")
check("sibling read", lambda: open(${JSON.stringify(sentinel)}).read())
check("sibling write", lambda: open(${JSON.stringify(sentinel)}, "w"))
check("script write", lambda: open(__file__, "w"))
check("network", lambda: socket.socket().bind(("127.0.0.1", 0)))
check("subprocess", lambda: subprocess.run(["/bin/echo", "child"], check=True))
print("env", os.getenv("LOCALAGENT_PYTHON_TEST_CANARY"))
`;
    process.env.LOCALAGENT_PYTHON_TEST_CANARY = "private fixture value";
    const boundary = await run(2, isolation);
    assert.equal(boundary.exitCode, 0, boundary.stderr);
    assert.match(boundary.stdout, /sibling read denied\nsibling write denied\nscript write denied\nnetwork denied\nsubprocess denied\nenv None/);
    assert.equal(await readFile(sentinel, "utf8"), "untouched");
    assert.equal(await readFile(join(workspace, "execution-r2/main.py"), "utf8"), isolation);
    await assert.rejects(run(3, 'print("a"*40000)'), /输出.*上限/);
    const abort = new AbortController();
    await assert.rejects(run(4, 'import time\nprint("working",flush=True)\ntime.sleep(100)', {
      signal: abort.signal, onOutput: () => abort.abort(new Error("主动停止测试")),
    }), /主动停止测试/);
    await assert.rejects(run(5, 'import time\ntime.sleep(100)'), /10 秒/);
    // 逐页写入确保 RSS 实际增长。有限探针最多申请 192 MiB，可识别仅启动了 Python 却未应用限额的回归。
    const memory = `import time
buffers = []
for _ in range(48):
    chunk = bytearray(4 * 1024**2)
    chunk[::4096] = b"X" * (len(chunk) // 4096)
    buffers.append(chunk)
    time.sleep(.01)
`;
    await assert.rejects(run(6, memory), /SIGKILL.*128 MiB/);
    console.log("PASS real isolated Python: command, stdout/stderr, exit, preserved revision, OS permissions, memory limit, timeout, output limits and cancellation");
  }
} finally {
  delete process.env.LOCALAGENT_PYTHON_TEST_CANARY;
  await rm(workspace, { recursive: true, force: true });
}
