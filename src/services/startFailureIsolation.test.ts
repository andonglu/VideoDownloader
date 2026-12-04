import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => {
  const local = {
    _data: {} as Record<string, unknown>,
    delayMs: 0,
    async get(key: string) {
      const snapshot = structuredClone(this._data[key]);
      if (this.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.delayMs));
      }
      return { [key]: snapshot };
    },
    async set(items: Record<string, unknown>) {
      if (this.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.delayMs));
      }
      Object.assign(this._data, items);
    },
    async remove(key: string) {
      delete this._data[key];
    },
  };
  const chromeMock = { storage: { local } };
  (globalThis as unknown as { chrome: unknown }).chrome = chromeMock;
  return { chromeMock, local };
});

import {
  START_FAILURE_ISOLATION_KEY,
  START_FAILURE_ISOLATION_UNAVAILABLE,
  clearStartFailureIsolation,
  getStartFailureIsolation,
  loadStartFailureIsolationMap,
  listStartFailureIsolations,
  markStartFailureIsolation,
  resetStartFailureIsolationForTests,
} from "./startFailureIsolation";

describe("启动失败隔离标记", () => {
  beforeEach(async () => {
    env.local._data = {};
    env.local.delayMs = 0;
    await resetStartFailureIsolationForTests();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    env.local.delayMs = 0;
    (globalThis as unknown as { chrome: unknown }).chrome = env.chromeMock;
    await resetStartFailureIsolationForTests().catch(() => {});
  });

  it("chrome.storage.local 不可用时，读写不能当成成功", async () => {
    (globalThis as unknown as { chrome: unknown }).chrome = {};
    await expect(
      markStartFailureIsolation("dash-missing", "idb write failed", "dash")
    ).rejects.toThrow(START_FAILURE_ISOLATION_UNAVAILABLE);
    await expect(loadStartFailureIsolationMap()).rejects.toThrow(
      START_FAILURE_ISOLATION_UNAVAILABLE
    );
  });

  it.each([
    ["load", () => loadStartFailureIsolationMap()],
    ["get", () => getStartFailureIsolation("hls-a")],
    ["list", () => listStartFailureIsolations()],
  ] as const)("storage.get Promise 拒绝时，%s 不吞错或修改已有标记", async (_name, read) => {
    await markStartFailureIsolation("hls-a", "pending", "hls");
    const before = structuredClone(env.local._data);
    const error = new Error("storage.get rejected");
    vi.spyOn(env.local, "get").mockRejectedValueOnce(error);

    await expect(read()).rejects.toBe(error);

    expect(env.local._data).toEqual(before);
    await markStartFailureIsolation("dash-next", "next", "dash");
    expect(await getStartFailureIsolation("hls-a")).toEqual(
      (before[START_FAILURE_ISOLATION_KEY] as Record<string, unknown>)["hls-a"]
    );
    expect(await getStartFailureIsolation("dash-next")).toMatchObject({ reason: "next" });
  });

  it.each([
    ["get", "mark"],
    ["get", "clear"],
    ["set", "mark"],
    ["set", "clear"],
    ["remove", "clear"],
  ] as const)("storage.%s Promise 拒绝时，%s 抛出原错、保留标记且不阻断下一 mutation", async (method, mutation) => {
    await markStartFailureIsolation("hls-a", "pending", "hls");
    if (method !== "remove") {
      await markStartFailureIsolation("dash-b", "other", "dash");
    }
    const before = await loadStartFailureIsolationMap();
    const error = new Error(`storage.${method} rejected`);
    const storageCall = vi.spyOn(env.local, method).mockRejectedValueOnce(error);
    const failed = mutation === "mark"
      ? markStartFailureIsolation("hls-a", "replacement", "hls")
      : clearStartFailureIsolation("hls-a", before["hls-a"]);
    const rejection = expect(failed).rejects.toBe(error);
    const next = markStartFailureIsolation("dash-next", "next", "dash");

    await rejection;
    await next;

    expect(storageCall).toHaveBeenCalled();
    const after = await loadStartFailureIsolationMap();
    expect(after["hls-a"]).toEqual(before["hls-a"]);
    expect(after["dash-b"]).toEqual(before["dash-b"]);
    expect(after["dash-next"]).toMatchObject({
      taskId: "dash-next", reason: "next", engine: "dash",
    });
    expect(Object.keys(after).sort()).toEqual([...Object.keys(before), "dash-next"].sort());
  });

  it("两个并发写入的隔离标记都会保留在同一张表里", async () => {
    env.local.delayMs = 40;
    await Promise.all([
      markStartFailureIsolation("hls-a", "fail-a", "hls"),
      markStartFailureIsolation("dash-b", "fail-b", "dash"),
    ]);
    env.local.delayMs = 0;
    const map = await loadStartFailureIsolationMap();
    expect(map["hls-a"]?.reason).toBe("fail-a");
    expect(map["dash-b"]?.reason).toBe("fail-b");
    expect((await getStartFailureIsolation("hls-a"))?.engine).toBe("hls");
    expect((await getStartFailureIsolation("dash-b"))?.engine).toBe("dash");
  });

  it("仅清除观察到的匹配标记，不影响同表的其他任务", async () => {
    await markStartFailureIsolation("hls-a", "pending", "hls");
    await markStartFailureIsolation("dash-b", "pending", "dash");
    const observed = (await getStartFailureIsolation("hls-a"))!;
    const other = await getStartFailureIsolation("dash-b");
    expect(observed).toMatchObject({ taskId: "hls-a", engine: "hls" });
    expect(other).toBeDefined();

    await clearStartFailureIsolation("hls-a", observed);

    expect(await getStartFailureIsolation("hls-a")).toBeUndefined();
    expect(await getStartFailureIsolation("dash-b")).toEqual(other);
  });

  it("同毫秒写入相同内容时，迟到的清理仍保留后写入的标记", async () => {
    const taskId = "dash-race";
    vi.spyOn(Date, "now").mockReturnValue(1234);
    await markStartFailureIsolation(taskId, "pending", "dash");
    const observed = (await getStartFailureIsolation(taskId))!;
    expect(observed.mutationId).toBeTruthy();

    await Promise.all([
      markStartFailureIsolation(taskId, "pending", "dash"),
      clearStartFailureIsolation(taskId, observed),
    ]);

    const current = await getStartFailureIsolation(taskId);
    expect(current).toMatchObject({ taskId, reason: "pending", engine: "dash", updatedAt: 1234 });
    expect(current?.mutationId).toBeTruthy();
    expect(current?.mutationId).not.toBe(observed.mutationId);
    await clearStartFailureIsolation(taskId, current);
    expect(await getStartFailureIsolation(taskId)).toBeUndefined();
  });

  it("兼容不含 mutationId 的旧标记，但不能用它清除后写入的新标记", async () => {
    const taskId = "legacy-hls";
    const legacy = { taskId, engine: "hls", reason: "pending", updatedAt: 1234 };
    env.local._data[START_FAILURE_ISOLATION_KEY] = { [taskId]: legacy };
    const observed = (await getStartFailureIsolation(taskId))!;
    expect(observed).toEqual(legacy);

    for (const mismatch of [{ taskId: "other" }, { engine: "dash" }, { reason: "old" }, { updatedAt: 1 }]) {
      await clearStartFailureIsolation(taskId, { ...observed, ...mismatch });
      expect(await getStartFailureIsolation(taskId)).toEqual(legacy);
    }
    await clearStartFailureIsolation(taskId, observed);
    expect(await getStartFailureIsolation(taskId)).toBeUndefined();

    vi.spyOn(Date, "now").mockReturnValue(legacy.updatedAt);
    await markStartFailureIsolation(taskId, legacy.reason, legacy.engine);
    const current = await getStartFailureIsolation(taskId);
    expect(current).toMatchObject(legacy);
    expect(current?.mutationId).toBeTruthy();
    await clearStartFailureIsolation(taskId, observed);
    expect(await getStartFailureIsolation(taskId)).toEqual(current);
  });
});
