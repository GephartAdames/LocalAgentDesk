/**
 * 设备独占：同一 platform+deviceId 同时只允许一个手机任务使用。
 */
import type { Store } from "./store.js";

export function deviceKey(platform: string, deviceId: string): string {
  return `${platform}:${deviceId}`;
}

export class DeviceBusyError extends Error {
  constructor(
    readonly key: string,
    readonly ownerTaskId: string,
  ) {
    super(`设备 ${key} 正被任务 ${ownerTaskId} 占用`);
  }
}

export function acquireDeviceLease(
  store: Store,
  input: { platform: string; deviceId: string; taskId: string; ttlMs?: number },
): void {
  const key = deviceKey(input.platform, input.deviceId);
  if (!input.deviceId) throw new Error("手机任务必须指定设备 ID");
  const ok = store.tryAcquireDeviceLease({
    deviceKey: key,
    taskId: input.taskId,
    ttlMs: input.ttlMs ?? 10 * 60_000,
  });
  if (!ok) {
    const owner = store.deviceLease(key);
    throw new DeviceBusyError(key, String(owner?.task_id ?? "unknown"));
  }
}

export function heartbeatDeviceLease(store: Store, platform: string, deviceId: string, ttlMs = 10 * 60_000): void {
  store.heartbeatDeviceLease(deviceKey(platform, deviceId), ttlMs);
}

export function releaseDeviceLease(store: Store, platform: string, deviceId: string, taskId: string): void {
  store.releaseDeviceLease(deviceKey(platform, deviceId), taskId);
}
