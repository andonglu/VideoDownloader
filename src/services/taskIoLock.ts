/**
 * Offscreen 上删除与合并 / 导出的互斥。
 *
 * 同一任务同一类操作可重入（合并成功后会自动导出），
 * 删除与合并/导出互相拒绝，避免保存中途被清掉。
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
  const depth = new Map<string, number>();

  function acquire(
    taskId: string,
    next: TaskIoOp
  ): TaskIoAcquireResult {
    const current = ops.get(taskId);

    if (current && current !== next) {
      if (next === "delete") {
        return {
          ok: false,
          error: "任务正在保存或合并，不能删除",
        };
      }

      return {
        ok: false,
        error: "任务正在删除，不能合并或导出",
      };
    }

    ops.set(taskId, next);
    depth.set(taskId, (depth.get(taskId) ?? 0) + 1);
    return { ok: true };
  }

  function release(taskId: string): void {
    const nextDepth = (depth.get(taskId) ?? 1) - 1;

    if (nextDepth <= 0) {
      depth.delete(taskId);
      ops.delete(taskId);
      return;
    }

    depth.set(taskId, nextDepth);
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

  function hold(
    taskId: string,
    next: TaskIoOp
  ): TaskIoAcquireResult {
    return acquire(taskId, next);
  }

  return { acquire, release, run, hold };
}

export const defaultTaskIoLock = createTaskIoLock();
