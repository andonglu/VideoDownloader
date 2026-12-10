import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_LIVE_CONCURRENCY,
  DEFAULT_VOD_CONCURRENCY,
  TaskQueue,
  getDefaultTaskQueue,
  resetDefaultTaskQueue,
  type QueueEngine,
  type TaskQueueRequest,
} from "./taskQueue";

function req(
  id: string,
  engine: QueueEngine,
  patch: Partial<TaskQueueRequest> = {}
): TaskQueueRequest {
  return {
    id,
    pool: engine === "hls-live" ? "live" : "vod",
    engine,
    mode: "start",
    tabId: 1,
    sourceUrl: `https://cdn.test/${id}`,
    ...patch,
  };
}

describe("TaskQueue 默认上限", () => {
  it("点播与直播默认上限均为 2，且互为独立池", () => {
    const queue = new TaskQueue();
    expect(queue.cap("vod")).toBe(DEFAULT_VOD_CONCURRENCY);
    expect(queue.cap("live")).toBe(DEFAULT_LIVE_CONCURRENCY);
    expect(DEFAULT_VOD_CONCURRENCY).toBe(2);
    expect(DEFAULT_LIVE_CONCURRENCY).toBe(2);
  });
});

describe("TaskQueue 动态点播上限（会员档位）", () => {
  it("升上限后可循环 promote 提升等待任务", () => {
    const queue = new TaskQueue({ vodConcurrency: 1 });
    queue.request(req("a", "hls"));
    queue.request(req("b", "dash"));
    queue.request(req("c", "direct"));

    queue.setVodConcurrency(3);
    expect(queue.cap("vod")).toBe(3);
    expect(queue.promote("vod")?.id).toBe("b");
    expect(queue.promote("vod")?.id).toBe("c");
    expect(queue.promote("vod")).toBeUndefined();
    expect(queue.size("vod")).toEqual({ running: 3, waiting: 0, cap: 3 });
  });

  it("降上限不打断在途任务，仅收紧新准入", () => {
    const queue = new TaskQueue({ vodConcurrency: 3 });
    queue.request(req("a", "hls"));
    queue.request(req("b", "hls"));
    queue.request(req("c", "hls"));

    queue.setVodConcurrency(1);
    expect(queue.cap("vod")).toBe(1);
    expect(queue.running("vod")).toHaveLength(3);

    const next = queue.request(req("d", "hls"));
    expect(next.admitted).toBe(false);
    expect(next.queued).toBe(true);

    // 在途逐个释放，直到低于新上限才放行等待任务
    expect(queue.release("a")).toBeUndefined();
    expect(queue.release("b")).toBeUndefined();
    expect(queue.release("c")?.id).toBe("d");
  });

  it("降到 0 后全部入队，且不影响直播池", () => {
    const queue = new TaskQueue({ vodConcurrency: 2 });
    queue.setVodConcurrency(0);
    expect(queue.request(req("v", "hls")).queued).toBe(true);
    expect(queue.request(req("l", "hls-live")).admitted).toBe(true);
    expect(queue.cap("live")).toBe(DEFAULT_LIVE_CONCURRENCY);
  });
});

describe("TaskQueue 点播限流", () => {
  it("满员则入队，不挤掉已运行任务", () => {
    const queue = new TaskQueue({ vodConcurrency: 1 });

    const first = queue.request(req("hls-1", "hls"));
    const second = queue.request(req("hls-2", "hls"));

    expect(first.admitted).toBe(true);
    expect(first.queued).toBe(false);
    expect(second.admitted).toBe(false);
    expect(second.queued).toBe(true);
    expect(queue.isRunning("hls-1")).toBe(true);
    expect(queue.isWaiting("hls-2")).toBe(true);
    expect(queue.isRunning("hls-2")).toBe(false);
    expect(queue.waiting("vod").map((item) => item.id)).toEqual([
      "hls-2",
    ]);
  });

  it("槽位释放后启动下一个（完成运行中任务会提升队列）", () => {
    const queue = new TaskQueue({ vodConcurrency: 1 });
    queue.request(req("hls-1", "hls"));
    queue.request(req("dash-2", "dash"));

    const next = queue.release("hls-1");

    expect(next?.id).toBe("dash-2");
    expect(queue.isRunning("dash-2")).toBe(true);
    expect(queue.isWaiting("dash-2")).toBe(false);
    expect(queue.isRunning("hls-1")).toBe(false);
    expect(queue.size("vod")).toEqual({
      running: 1,
      waiting: 0,
      cap: 1,
    });
  });

  it("取消运行中任务会提升下一个；取消排队任务不会误伤运行中任务", () => {
    const queue = new TaskQueue({ vodConcurrency: 1 });
    queue.request(req("hls-1", "hls"));
    queue.request(req("hls-2", "hls"));
    queue.request(req("hls-3", "hls"));

    expect(queue.release("hls-2", { promote: true })).toBeUndefined();
    expect(queue.isWaiting("hls-2")).toBe(false);
    expect(queue.isRunning("hls-1")).toBe(true);
    expect(queue.waiting("vod").map((item) => item.id)).toEqual([
      "hls-3",
    ]);

    const next = queue.release("hls-1");
    expect(next?.id).toBe("hls-3");
    expect(queue.isRunning("hls-3")).toBe(true);
  });

  it("释放运行槽时 promote: false 不会自动提升", () => {
    const queue = new TaskQueue({ vodConcurrency: 1 });
    queue.request(req("hls-1", "hls"));
    queue.request(req("hls-2", "hls"));

    expect(queue.release("hls-1", { promote: false })).toBeUndefined();
    expect(queue.isWaiting("hls-2")).toBe(true);
    expect(queue.isRunning("hls-2")).toBe(false);
  });

  it("释放幂等：重复释放不会再次提升或抛错", () => {
    const queue = new TaskQueue({ vodConcurrency: 1 });
    queue.request(req("hls-1", "hls"));
    queue.request(req("hls-2", "hls"));

    const first = queue.release("hls-1");
    const second = queue.release("hls-1");

    expect(first?.id).toBe("hls-2");
    expect(second).toBeUndefined();
    expect(queue.isRunning("hls-2")).toBe(true);
    expect(queue.size("vod").running).toBe(1);
  });
});

describe("TaskQueue 暂停准入与运行接管", () => {
  it("暂停期间不准入新请求，也不通过 promote 或 release 提升任务", () => {
    const queue = new TaskQueue();
    const running = queue.request(req("existing", "hls")).item;
    queue.setSuspended(true);

    expect(queue.request(req("existing", "hls"))).toEqual({
      admitted: false,
      queued: false,
      item: running,
    });
    expect(queue.isRunning("existing")).toBe(true);
    expect(queue.request(req("vod", "dash"))).toMatchObject({
      admitted: false,
      queued: true,
    });
    expect(queue.request(req("live", "hls-live"))).toMatchObject({
      admitted: false,
      queued: true,
    });
    expect(queue.promote("live")).toBeUndefined();
    expect(queue.release("existing")).toBeUndefined();
    expect(queue.isWaiting("vod")).toBe(true);
    expect(queue.isWaiting("live")).toBe(true);

    queue.setSuspended(false);
    expect(queue.running()).toEqual([]);
    expect(queue.promote("vod")?.id).toBe("vod");
    expect(queue.promote("live")?.id).toBe("live");
    expect(queue.request(req("new", "hls")).admitted).toBe(true);
  });

  it("暂停时也能接管已运行的任务，清除同 ID 等待项并计入超额占用", () => {
    const queue = new TaskQueue({ vodConcurrency: 1 });
    queue.request(req("existing", "hls"));
    queue.setSuspended(true);
    const waiting = queue.request(req("adopted", "dash"));
    const adopted = { ...waiting.item, mode: "resume" as const };
    expect(waiting.queued).toBe(true);

    expect(queue.adoptRunning(adopted)).toBeUndefined();
    queue.adoptRunning(adopted);
    expect(queue.isWaiting(adopted.id)).toBe(false);
    expect(queue.get(adopted.id)).toEqual(adopted);
    expect(queue.size("vod")).toEqual({ running: 2, waiting: 0, cap: 1 });

    queue.setSuspended(false);
    expect(queue.request(req("next", "direct"))).toMatchObject({
      admitted: false,
      queued: true,
    });
    expect(queue.promote("vod")).toBeUndefined();
    expect(queue.release("existing")).toBeUndefined();
    expect(queue.size("vod")).toEqual({ running: 1, waiting: 1, cap: 1 });
    expect(queue.release(adopted.id)?.id).toBe("next");
    expect(queue.running("vod")).toEqual(["next"]);
  });

  it("接管后即使还有空槽，也不自动提升其他等待任务", () => {
    const queue = new TaskQueue({ vodConcurrency: 2 });
    queue.setSuspended(true);
    const { item } = queue.request(req("adopted", "hls"));
    queue.request(req("next", "dash"));
    queue.setSuspended(false);

    queue.adoptRunning(item);
    expect(queue.running("vod")).toEqual(["adopted"]);
    expect(queue.waiting("vod").map(({ id }) => id)).toEqual(["next"]);
    expect(queue.promote("vod")?.id).toBe("next");
  });
});

describe("TaskQueue 直播独立槽", () => {
  it("点播满员时直播仍可立即启动，直播满员也不阻塞点播", () => {
    const queue = new TaskQueue({
      vodConcurrency: 1,
      liveConcurrency: 1,
    });

    const vod1 = queue.request(req("hls-1", "hls"));
    const vod2 = queue.request(req("hls-2", "hls"));
    const live1 = queue.request(req("live-1", "hls-live"));
    const live2 = queue.request(req("live-2", "hls-live"));
    const vod3 = queue.request(req("dash-3", "dash"));

    expect(vod1.admitted).toBe(true);
    expect(vod2.queued).toBe(true);
    expect(live1.admitted).toBe(true);
    expect(live2.queued).toBe(true);
    expect(vod3.queued).toBe(true);

    expect(queue.isRunning("live-1")).toBe(true);
    expect(queue.isRunning("hls-1")).toBe(true);
    expect(queue.waiting("live").map((item) => item.id)).toEqual([
      "live-2",
    ]);
    // 同一毫秒入队时 compareItems 用 id 排序，不能依赖 FIFO 顺序。
    expect(queue.waiting("vod").map((item) => item.id).sort()).toEqual([
      "dash-3",
      "hls-2",
    ]);

    const nextLive = queue.release("live-1");
    expect(nextLive?.id).toBe("live-2");
    expect(queue.isWaiting("hls-2")).toBe(true);
  });
});

describe("TaskQueue 继续与优先级", () => {
  it("继续时若本池已满则重新入队，模式为 resume", () => {
    const queue = new TaskQueue({ vodConcurrency: 1 });
    queue.request(req("hls-1", "hls"));

    const resume = queue.request(
      req("hls-paused", "hls", { mode: "resume" })
    );

    expect(resume.admitted).toBe(false);
    expect(resume.queued).toBe(true);
    expect(resume.item.mode).toBe("resume");
    expect(queue.isWaiting("hls-paused")).toBe(true);
    expect(queue.isRunning("hls-paused")).toBe(false);

    const next = queue.release("hls-1");
    expect(next?.id).toBe("hls-paused");
    expect(next?.mode).toBe("resume");
  });

  it("同优先级按入队时间 FIFO，更高优先级先出队", () => {
    let now = 1_000;
    const queue = new TaskQueue({
      vodConcurrency: 1,
      now: () => now,
    });

    queue.request(req("hls-1", "hls"));
    now = 2_000;
    queue.request(req("low-a", "hls"));
    now = 3_000;
    queue.request(req("low-b", "dash"));
    now = 4_000;
    queue.request(req("high", "hls", { priority: 1 }));

    expect(queue.waiting("vod").map((item) => item.id)).toEqual([
      "high",
      "low-a",
      "low-b",
    ]);

    expect(queue.release("hls-1")?.id).toBe("high");
    expect(queue.release("high")?.id).toBe("low-a");
    expect(queue.release("low-a")?.id).toBe("low-b");
  });
});

describe("resetDefaultTaskQueue", () => {
  afterEach(() => {
    resetDefaultTaskQueue();
  });

  it("可重置单例上限，互不影响产品缺省值", () => {
    const queue = resetDefaultTaskQueue({ vodConcurrency: 1 });
    expect(getDefaultTaskQueue()).toBe(queue);
    queue.request(req("a", "hls"));
    expect(queue.request(req("b", "hls")).queued).toBe(true);

    const restored = resetDefaultTaskQueue();
    expect(restored.cap("vod")).toBe(DEFAULT_VOD_CONCURRENCY);
    expect(restored.size("vod").running).toBe(0);
  });
});

describe("Direct 占用点播槽", () => {
  it("Direct 与 HLS / DASH 共享点播上限，不占用直播槽", () => {
    const queue = new TaskQueue({ vodConcurrency: 2, liveConcurrency: 1 });
    const hls = queue.request(req("hls-1", "hls"));
    const dash = queue.request(req("dash-1", "dash"));
    const direct = queue.request(req("file-1", "direct"));
    const live = queue.request(req("live-1", "hls-live"));

    expect(hls.admitted).toBe(true);
    expect(dash.admitted).toBe(true);
    expect(direct.queued).toBe(true);
    expect(direct.item.pool).toBe("vod");
    expect(live.admitted).toBe(true);
    expect(queue.size("vod")).toEqual({ running: 2, waiting: 1, cap: 2 });
    expect(queue.size("live")).toEqual({ running: 1, waiting: 0, cap: 1 });

    expect(queue.release("hls-1")?.id).toBe("file-1");
    expect(queue.isRunning("file-1")).toBe(true);
  });
});
