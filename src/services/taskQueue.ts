/**
 * 跨引擎任务级队列：点播（HLS + DASH + Direct）与直播分池限流。
 *
 * 这是内存队列，不写 IndexedDB，也不改变各引擎的分片级并发。
 * Direct 占用点播槽，不占用直播槽。
 */
export type QueuePool = "vod" | "live";

export type QueueEngine = "hls" | "dash" | "direct" | "hls-live";

export type QueueMode = "start" | "resume";

export const DEFAULT_VOD_CONCURRENCY = 2;

export const DEFAULT_LIVE_CONCURRENCY = 2;

export interface TaskQueueItem {
  id: string;
  pool: QueuePool;
  engine: QueueEngine;
  mode: QueueMode;
  /** 数值更大的先出队，缺省 0 */
  priority: number;
  enqueuedAt: number;
  tabId: number;
  sourceUrl: string;
  filenameStem?: string;
  variantUri?: string | null;
  videoRepresentationId?: string | null;
  audioRepresentationId?: string | null;
  /** 仅音频（C-E）；直播忽略该字段。 */
  audioOnly?: boolean;
  /** 任务创建时解析的下载目录（C-F）。 */
  downloadFolder?: string;
}

export type TaskQueueRequest = Omit<
  TaskQueueItem,
  "enqueuedAt" | "priority"
> & {
  priority?: number;
  enqueuedAt?: number;
};

export interface TaskQueueDecision {
  admitted: boolean;
  queued: boolean;
  item: TaskQueueItem;
}

export interface TaskQueueOptions {
  vodConcurrency?: number;
  liveConcurrency?: number;
  now?: () => number;
}

export interface PoolSize {
  running: number;
  waiting: number;
  cap: number;
}

function poolOf(engine: QueueEngine): QueuePool {
  return engine === "hls-live" ? "live" : "vod";
}

function compareItems(a: TaskQueueItem, b: TaskQueueItem): number {
  if (a.priority !== b.priority) return b.priority - a.priority;
  if (a.enqueuedAt !== b.enqueuedAt) return a.enqueuedAt - b.enqueuedAt;
  return a.id.localeCompare(b.id);
}

export class TaskQueue {
  private vodCap: number;
  private readonly liveCap: number;
  private readonly now: () => number;
  private readonly runningVod = new Set<string>();
  private readonly runningLive = new Set<string>();
  private readonly runningItems = new Map<string, TaskQueueItem>();
  private readonly waitingItems: TaskQueueItem[] = [];
  private suspended = false;

  constructor(options: TaskQueueOptions = {}) {
    this.vodCap = Math.max(
      0,
      options.vodConcurrency ?? DEFAULT_VOD_CONCURRENCY
    );
    this.liveCap = Math.max(
      0,
      options.liveConcurrency ?? DEFAULT_LIVE_CONCURRENCY
    );
    this.now = options.now ?? Date.now;
  }

  cap(pool: QueuePool): number {
    return pool === "live" ? this.liveCap : this.vodCap;
  }

  isRunning(id: string): boolean {
    return this.runningItems.has(id);
  }

  isWaiting(id: string): boolean {
    return this.waitingItems.some((item) => item.id === id);
  }

  has(id: string): boolean {
    return this.isRunning(id) || this.isWaiting(id);
  }

  get(id: string): TaskQueueItem | undefined {
    const running = this.runningItems.get(id);
    if (running) return running;
    return this.waitingItems.find((item) => item.id === id);
  }

  running(pool?: QueuePool): string[] {
    if (pool === "live") return [...this.runningLive];
    if (pool === "vod") return [...this.runningVod];
    return [...this.runningItems.keys()];
  }

  waiting(pool?: QueuePool): TaskQueueItem[] {
    const items = [...this.waitingItems].sort(compareItems);
    if (!pool) return items;
    return items.filter((item) => item.pool === pool);
  }

  size(pool: QueuePool): PoolSize {
    const running =
      pool === "live" ? this.runningLive.size : this.runningVod.size;
    return {
      running,
      waiting: this.waitingItems.filter((item) => item.pool === pool)
        .length,
      cap: this.cap(pool),
    };
  }

  /** 暂停新任务准入；解除暂停不会自动提升任务。 */
  setSuspended(suspended: boolean): void {
    this.suspended = suspended;
  }

  /**
   * 动态调整点播并发上限（会员档位变化）。不重建队列：
   * 降上限不打断在途任务（仅收紧新准入）；升上限后由调用方
   * 循环 promote("vod") 提升等待任务。
   */
  setVodConcurrency(cap: number): void {
    this.vodCap = Math.max(0, cap);
  }

  /** 登记已在执行的任务，不受暂停或上限限制，也不提升等待任务。 */
  adoptRunning(item: TaskQueueItem): void {
    this.removeWaiting(item.id);
    this.addRunning(item);
  }

  /**
   * 申请运行。已在运行则维持运行（暂停时不返回准入）；
   * 已在排队则更新载荷后仍排队；未暂停且有空位则占槽，否则入队。
   */
  request(request: TaskQueueRequest): TaskQueueDecision {
    const pool = request.pool ?? poolOf(request.engine);
    const item: TaskQueueItem = {
      ...request,
      pool,
      priority: request.priority ?? 0,
      enqueuedAt: request.enqueuedAt ?? this.now(),
    };

    const existingRunning = this.runningItems.get(item.id);
    if (existingRunning) {
      if (this.suspended) {
        return { admitted: false, queued: false, item: existingRunning };
      }
      const merged = { ...existingRunning, ...item };
      this.runningItems.set(item.id, merged);
      return { admitted: true, queued: false, item: merged };
    }

    const waitingIndex = this.waitingItems.findIndex(
      (entry) => entry.id === item.id
    );
    if (waitingIndex >= 0) {
      const merged = { ...this.waitingItems[waitingIndex], ...item };
      this.waitingItems[waitingIndex] = merged;
      return { admitted: false, queued: true, item: merged };
    }

    if (this.hasFreeSlot(pool)) {
      this.addRunning(item);
      return { admitted: true, queued: false, item };
    }

    this.waitingItems.push(item);
    return { admitted: false, queued: true, item };
  }

  /**
   * 从运行或等待集合中移除任务。
   * `promote` 缺省为 true：若释放的是运行槽，则把同池下一个等待任务
   * 升为运行并返回。
   */
  release(
    id: string,
    options: { promote?: boolean } = {}
  ): TaskQueueItem | undefined {
    const promote = options.promote !== false;
    const running = this.runningItems.get(id);

    if (running) {
      this.removeRunning(id);
      if (!promote) return undefined;
      return this.promote(running.pool);
    }

    this.removeWaiting(id);
    return undefined;
  }

  /** 有可用槽位时，提升同池优先级最高的等待任务。 */
  promote(pool: QueuePool): TaskQueueItem | undefined {
    if (!this.hasFreeSlot(pool)) return undefined;

    let chosen = -1;
    for (let i = 0; i < this.waitingItems.length; i += 1) {
      const item = this.waitingItems[i];
      if (item.pool !== pool) continue;
      if (
        chosen < 0 ||
        compareItems(item, this.waitingItems[chosen]) < 0
      ) {
        chosen = i;
      }
    }

    if (chosen < 0) return undefined;

    const next = this.waitingItems.splice(chosen, 1)[0];
    this.addRunning(next);
    return next;
  }

  clear(): void {
    this.runningVod.clear();
    this.runningLive.clear();
    this.runningItems.clear();
    this.waitingItems.length = 0;
  }

  private hasFreeSlot(pool: QueuePool): boolean {
    if (this.suspended) return false;
    const running =
      pool === "live" ? this.runningLive.size : this.runningVod.size;
    return running < this.cap(pool);
  }

  private removeWaiting(id: string): void {
    const index = this.waitingItems.findIndex((item) => item.id === id);
    if (index >= 0) this.waitingItems.splice(index, 1);
  }

  private addRunning(item: TaskQueueItem): void {
    this.runningItems.set(item.id, item);
    if (item.pool === "live") {
      this.runningVod.delete(item.id);
      this.runningLive.add(item.id);
    } else {
      this.runningLive.delete(item.id);
      this.runningVod.add(item.id);
    }
  }

  private removeRunning(id: string): void {
    this.runningItems.delete(id);
    this.runningVod.delete(id);
    this.runningLive.delete(id);
  }
}

let defaultQueue = new TaskQueue();

export function getDefaultTaskQueue(): TaskQueue {
  return defaultQueue;
}

/** 供测试重置单例；产品代码使用缺省上限。 */
export function resetDefaultTaskQueue(
  options: TaskQueueOptions = {}
): TaskQueue {
  defaultQueue = new TaskQueue(options);
  return defaultQueue;
}
