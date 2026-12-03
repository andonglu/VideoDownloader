/**
 * 启动失败且 IndexedDB 的 failed 状态未能落盘时，用 chrome.storage.local
 * 留下隔离标记。浏览器重启后 hydrate 先看标记，避免把仍为 queued 的记录重新入队。
 * 不伪造 IndexedDB 写入成功；标记在 failed / 终态 / 删除成功写入后清除。
 *
 * 需要 Manifest 的 `storage` 权限。chrome.storage.local 不可用时，读写会抛错，
 * 不会当成写入成功或读到空表。mark / clear 经同一队列串行化，避免并发覆盖。
 */
export const START_FAILURE_ISOLATION_KEY = "vdStartFailureIsolation";

export const START_FAILURE_ISOLATION_UNAVAILABLE =
  "chrome.storage.local 不可用，无法读写启动失败隔离标记";

export type IsolatedStartFailure = {
  taskId: string;
  reason: string;
  engine?: string;
  updatedAt: number;
  mutationId?: string;
};

type IsolationMap = Record<string, IsolatedStartFailure>;

function localArea(): chrome.storage.StorageArea | undefined {
  const chromeApi = (
    globalThis as unknown as {
      chrome?: { storage?: { local?: chrome.storage.StorageArea } };
    }
  ).chrome;
  return chromeApi?.storage?.local;
}

function requireLocalArea(): chrome.storage.StorageArea {
  const area = localArea();
  if (!area) {
    throw new Error(START_FAILURE_ISOLATION_UNAVAILABLE);
  }
  return area;
}

async function readMap(): Promise<IsolationMap> {
  const area = requireLocalArea();
  const result = (await area.get(START_FAILURE_ISOLATION_KEY)) as Record<
    string,
    unknown
  >;
  const raw = result?.[START_FAILURE_ISOLATION_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return raw as IsolationMap;
}

async function writeMap(map: IsolationMap): Promise<void> {
  const area = requireLocalArea();
  if (Object.keys(map).length === 0) {
    if (typeof area.remove === "function") {
      await area.remove(START_FAILURE_ISOLATION_KEY);
      return;
    }
  }
  await area.set({ [START_FAILURE_ISOLATION_KEY]: map });
}

let mutationTail: Promise<unknown> = Promise.resolve();

function enqueueIsolationMutation<T>(work: () => Promise<T>): Promise<T> {
  const run = mutationTail.then(work, work);
  mutationTail = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

export async function markStartFailureIsolation(
  taskId: string,
  reason: string,
  engine?: string
): Promise<void> {
  if (!taskId) return;
  await enqueueIsolationMutation(async () => {
    const map = await readMap();
    map[taskId] = {
      taskId,
      reason,
      engine,
      updatedAt: Date.now(),
      mutationId: crypto.randomUUID(),
    };
    await writeMap(map);
  });
}

export async function clearStartFailureIsolation(
  taskId: string,
  expected?: IsolatedStartFailure
): Promise<void> {
  if (!taskId) return;
  await enqueueIsolationMutation(async () => {
    const map = await readMap();
    const current = map[taskId];
    if (!current) return;
    if (expected && (current.taskId !== taskId || expected.taskId !== taskId ||
        current.reason !== expected.reason || current.engine !== expected.engine ||
        current.updatedAt !== expected.updatedAt || current.mutationId !== expected.mutationId)) return;
    delete map[taskId];
    await writeMap(map);
  });
}

export async function getStartFailureIsolation(
  taskId: string
): Promise<IsolatedStartFailure | undefined> {
  const map = await readMap();
  return map[taskId];
}

export async function listStartFailureIsolations(): Promise<
  IsolatedStartFailure[]
> {
  return Object.values(await readMap());
}

export async function loadStartFailureIsolationMap(): Promise<IsolationMap> {
  return readMap();
}

export async function resetStartFailureIsolationForTests(): Promise<void> {
  await enqueueIsolationMutation(async () => {
    await writeMap({});
  });
}
