const minute = 60_000;
export const maxQaReplyLength = 64_000;

/** 建联期间用较短时限。收到回合受理后按公开文本的实际进展计时，另有整个回合的预算。 */
export function qaTurnDeadline(agent: string, caller: AbortSignal) {
  caller.throwIfAborted();
  const timeout = new AbortController();
  const signal = AbortSignal.any([caller, timeout.signal]);
  function alarm(duration: number, message: string) {
    return setTimeout(() => timeout.abort(new Error(agent + message)), duration).unref();
  }
  const total = alarm(30 * minute, " 单个回合已超过 30 分钟。");
  let idle = alarm(3 * minute, " 连接或任务受理超过 3 分钟。");
  function resetIdle(message: string) {
    clearTimeout(idle);
    idle = alarm(10 * minute, message);
  }
  return {
    signal,
    accepted: () => resetIdle(" 已受理任务，等待首段公开输出超过 10 分钟。"),
    receivedText: () => resetIdle(" 公开输出已停顿 10 分钟，未收到完整回执。"),
    close() {
      clearTimeout(idle);
      clearTimeout(total);
    },
  };
}
