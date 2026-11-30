/**
 * 阶段模块可用的能力面（RunnerHost）。
 *
 * 单独成文件的原因：runner-context 提供数据目录与阶段常量，被 runner-services 引用；
 * 若接口也放在那边，services 又需要实现它，就会形成 cycle。这里只依赖各实现模块的类型。
 */
import type { RunnerReviewGate } from "./codex-review.js";
import type { Store } from "./store.js";
import type { Secrets } from "./secrets.js";
import type { RunnerServices } from "./runner-services.js";
import type { RunnerPaths } from "./runner-context.js";
import type { ModelCredentials } from "./model.js";
import type { PlannerDeps } from "./planner.js";
import type { Budget } from "./types.js";

/**
 * 阶段模块可用的能力面：只暴露写状态、发事件、算预算和控制状态。
 *
 * 阶段模块不直接持有 RunnerController，避免「阶段 → 控制器 → 阶段」的循环依赖；
 * 生命周期切换（pause/cancel/resume/finish）仍只在控制器里实现。
 */
export interface RunnerHost {
  readonly store: Store;
  readonly reviewGate: RunnerReviewGate;
  readonly paths: RunnerPaths;
  readonly secrets: Secrets;
  readonly services: RunnerServices;
  setStage(taskId: string, stage: string, message: string, nextAction: string): void;
  notify(): void;
  plannerDeps(taskId: string, credentials: ModelCredentials): PlannerDeps;
  budgetExceeded(taskId: string, budget: Budget): string;
  controlState(taskId: string): { pause: boolean; cancel: boolean };
  applyControl(taskId: string): void;
}
