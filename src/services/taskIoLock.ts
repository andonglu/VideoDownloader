/**
 * Offscreen 上删除与合并 / 导出的互斥。
 *
 * 同一任务同一时刻只允许一个外部入口持有锁。合并后自动导出、
 * 导出时因产物缺失而重新合并，应调用不抢锁的 Core 函数，
 * 由外层入口为整条操作链持有一次锁。第二个独立请求立即拒绝。
 */

export type TaskIoOp = "delete" | "merge-export";

export interface TaskIoAcquireOk {
  ok: true;
}

export interface TaskIoAcquireFail {
  ok: false;
  error: string;
}

export type TaskIoAcquireResult = TaskIoAcquireOk | TaskIoAcquireFail;

export function createTaskIoLock() {
  const ops = new Map<string, TaskIoOp>();

  function acquire(
    taskId: string,
    next: TaskIoOp
  ): TaskIoAcquireResult {
    const current = ops.get(taskId);

    if (current) {
      if (next === "delete" && current !== "delete") {
        return {
          ok: false,
          error: "任务正在保存或合并，不能删除",
        };
      }

      if (current === "delete" && next !== "delete") {
        return {
          ok: false,
          error: "任务正在删除，不能合并或导出",
        };
      }

      if (next === "delete") {
        return { ok: false, error: "任务正在删除" };
      }

      return { ok: false, error: "任务正在合并或导出" };
    }

    ops.set(taskId, next);
    return { ok: true };
  }

  function release(taskId: string): void {
    ops.delete(taskId);
  }

  async function run<T extends { ok: boolean; error?: string }>(
    taskId: string,
    next: TaskIoOp,
    fn: () => Promise<T>
  ): Promise<T | TaskIoAcquireFail> {
    const got = acquire(taskId, next);

    if (!got.ok) return got;

    try {
      return await fn();
    } finally {
      release(taskId);
    }
  }

  function isHeld(taskId: string): boolean {
    return ops.has(taskId);
  }

  return { acquire, release, run, isHeld };
}

export const defaultTaskIoLock = createTaskIoLock();
