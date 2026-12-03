import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => {
  const local = {
    _data: {} as Record<string, unknown>,
    delayMs: 0,
    async get(key: string) {
      const snapshot = this._data[key];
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
  START_FAILURE_ISOLATION_UNAVAILABLE,
  getStartFailureIsolation,
  loadStartFailureIsolationMap,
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
});
