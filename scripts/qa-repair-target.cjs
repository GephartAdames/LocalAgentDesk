// 上层工作台中断时，IPC 断开会同步收回本次本机夹具的进程组。
const { spawn } = require("node:child_process");
const [executable, ...args] = process.argv.slice(2);
const target = spawn(executable, args, { stdio: ["ignore", "inherit", "ignore"], detached: true });
let ending = false;
function stopGroup(signal) {
  if (!target.pid) return;
  try {
    process.kill(-target.pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") process.exitCode = 1;
  }
}
function stop() {
  if (ending) return;
  ending = true;
  stopGroup("SIGTERM");
  setTimeout(() => {
    stopGroup("SIGKILL");
    process.exit(process.exitCode || 0);
  }, 250);
}
target.once("error", () => {
  process.exitCode = 1;
  stop();
});
target.once("exit", stop);
process.once("disconnect", stop);
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
setTimeout(stop, 70000).unref();
