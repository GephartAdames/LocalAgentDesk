import assert from "node:assert/strict";
import { mock } from "node:test";
import { qaTurnDeadline } from "../src/qaTurnDeadline.js";

// 真实定时器实现，使用虚拟时间推进连接、首段、片间和绝对预算。
mock.timers.enable({apis: ["setTimeout"]});
try {
  const minute = 60_000;
  const create = () => qaTurnDeadline("fixture", new AbortController().signal);
  const startup = create();
  mock.timers.tick(3 * minute - 1);
  assert(!startup.signal.aborted);
  mock.timers.tick(1);
  assert.match(startup.signal.reason.message, /连接或任务受理/);
  startup.close();
  const firstText = create();
  firstText.accepted();
  mock.timers.tick(10 * minute);
  assert.match(firstText.signal.reason.message, /首段公开输出/);
  firstText.close();
  const stream = create();
  stream.accepted();
  mock.timers.tick(9 * minute);
  stream.receivedText();
  mock.timers.tick(10 * minute - 1);
  assert(!stream.signal.aborted);
  mock.timers.tick(1);
  assert.match(stream.signal.reason.message, /公开输出已停顿/);
  stream.close();
  const absolute = create();
  absolute.accepted();
  for (let i = 0; i < 3; i++) {
    mock.timers.tick(9 * minute);
    absolute.receivedText();
  }
  mock.timers.tick(3 * minute);
  assert.match(absolute.signal.reason.message, /单个回合/);
  absolute.close();
  const caller = new AbortController();
  const cancelled = qaTurnDeadline("fixture", caller.signal);
  caller.abort(new Error("主动取消"));
  assert.equal(cancelled.signal.reason, caller.signal.reason);
  cancelled.close();
  const closed = create();
  closed.close();
  mock.timers.tick(31 * minute);
  assert(!closed.signal.aborted);
} finally {
  mock.timers.reset();
}
console.log("PASS QA startup, first response, streaming and overall deadlines, cancellation and cleanup");
