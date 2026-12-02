import { describe, expect, it } from "vitest";

import { createTaskIoLock } from "./taskIoLock";

describe("taskIoLock 删除与合并/导出互斥", () => {
  it("删除进行中时拒绝合并或导出，并保持删除锁", async () => {
    const lock = createTaskIoLock();
    let releaseDelete: () => void = () => {};

    const deleting = lock.run("t1", "delete", async () => {
      await new Promise<void>((resolve) => {
        releaseDelete = resolve;
      });
      return { ok: true };
    });

    await Promise.resolve();

    expect(await lock.run("t1", "merge-export", async () => ({ ok: true }))).toEqual({
      ok: false,
      error: "任务正在删除，不能合并或导出",
    });

    releaseDelete();
    expect(await deleting).toEqual({ ok: true });

    expect(await lock.run("t1", "merge-export", async () => ({ ok: true }))).toEqual(
      { ok: true }
    );
  });

  it("合并或导出进行中时拒绝删除，任务保持原状", async () => {
    const lock = createTaskIoLock();
    let releaseExport: () => void = () => {};

    const exporting = lock.run("t1", "merge-export", async () => {
      await new Promise<void>((resolve) => {
        releaseExport = resolve;
      });
      return { ok: true };
    });

    await Promise.resolve();

    expect(await lock.run("t1", "delete", async () => ({ ok: true }))).toEqual({
      ok: false,
      error: "任务正在保存或合并，不能删除",
    });

    releaseExport();
    expect(await exporting).toEqual({ ok: true });
  });

  it("合并与导出可重入，hold 能盖住自动导出前的空隙", async () => {
    const lock = createTaskIoLock();
    const order: string[] = [];

    const merge = lock.run("t1", "merge-export", async () => {
      order.push("merge-start");
      const hold = lock.hold("t1", "merge-export");
      expect(hold.ok).toBe(true);

      void lock
        .run("t1", "merge-export", async () => {
          order.push("export");
          return { ok: true };
        })
        .finally(() => {
          if (hold.ok) lock.release("t1");
          order.push("hold-released");
        });

      order.push("merge-end");
      return { ok: true };
    });

    expect(await merge).toEqual({ ok: true });
    await Promise.resolve();
    await Promise.resolve();

    expect(order).toContain("export");
    expect(
      await lock.run("t1", "delete", async () => ({ ok: true }))
    ).toEqual({ ok: true });
  });
});
