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

  it("两个独立导出请求同时到达时只执行一个", async () => {
    const lock = createTaskIoLock();
    const started: string[] = [];
    let releaseFirst: () => void = () => {};

    const first = lock.run("t1", "merge-export", async () => {
      started.push("first");
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      started.push("first-done");
      return { ok: true };
    });

    await Promise.resolve();

    const second = await lock.run("t1", "merge-export", async () => {
      started.push("second");
      return { ok: true };
    });

    expect(second).toEqual({
      ok: false,
      error: "任务正在合并或导出",
    });
    expect(started).toEqual(["first"]);

    releaseFirst();
    expect(await first).toEqual({ ok: true });
    expect(started).toEqual(["first", "first-done"]);

    const third = await lock.run("t1", "merge-export", async () => {
      started.push("third");
      return { ok: true };
    });
    expect(third).toEqual({ ok: true });
    expect(started).toEqual(["first", "first-done", "third"]);
  });

  it("两个独立合并请求同时到达时只执行一个", async () => {
    const lock = createTaskIoLock();
    let releaseFirst: () => void = () => {};

    const first = lock.run("t1", "merge-export", async () => {
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      return { ok: true, role: "merge" };
    });

    await Promise.resolve();

    const second = await lock.run("t1", "merge-export", async () => ({
      ok: true,
      role: "merge-2",
    }));

    expect(second).toEqual({
      ok: false,
      error: "任务正在合并或导出",
    });

    releaseFirst();
    expect(await first).toEqual({ ok: true, role: "merge" });
  });

  it("同一把锁内的合并后自动导出不是第二个独立请求", async () => {
    const lock = createTaskIoLock();
    const order: string[] = [];
    let releaseExport: () => void = () => {};

    const chain = lock.run("t1", "merge-export", async () => {
      order.push("merge-core");
      // 内部 Core 不再 acquire；若这里再 run 一次会被当成独立请求
      await new Promise<void>((resolve) => {
        releaseExport = resolve;
      });
      order.push("export-core");
      return { ok: true };
    });

    await Promise.resolve();

    const independent = await lock.run("t1", "merge-export", async () => {
      order.push("independent-export");
      return { ok: true };
    });

    expect(independent).toEqual({
      ok: false,
      error: "任务正在合并或导出",
    });
    expect(order).toEqual(["merge-core"]);

    releaseExport();
    expect(await chain).toEqual({ ok: true });
    expect(order).toEqual(["merge-core", "export-core"]);
    expect(lock.isHeld("t1")).toBe(false);
  });
});
