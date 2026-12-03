/**
 * 启动失败且 IndexedDB 的 failed 状态未能落盘时，用 chrome.storage.local
 * 留下隔离标记。浏览器重启后 hydrate 先看标记，避免把仍为 queued 的记录重新入队。
 * 不伪造 IndexedDB 写入成功；标记在 failed / 终态 / 删除成功写入后清除。
 */
export const START_FAILURE_ISOLATION_KEY = "vdStartFailureIsolation";

export type IsolatedStartFailure = {
  taskId: string;
  reason: string;
  engine?: string;
  updatedAt: number;
};

type IsolationMap = Record<string, IsolatedStartFailure>;

function localArea(): chrome.storage.StorageArea | undefined {
  const chromeApi = (globalThis as unknown as { chrome?: { storage?: { local?: chrome.storage.StorageArea } } }).chrome;
  return chromeApi?.storage?.local;
}

async function readMap(): Promise<IsolationMap> {
  const area = localArea();
  if (!area) return {};
  const result = (await area.get(START_FAILURE_ISOLATION_KEY)) as Record<string, unknown>;
  const raw = result?.[START_FAILURE_ISOLATION_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return raw as IsolationMap;
}

async function writeMap(map: IsolationMap): Promise<void> {
  const area = localArea();
  if (!area) return;
  if (Object.keys(map).length === 0) {
    if (typeof area.remove === "function") {
      await area.remove(START_FAILURE_ISOLATION_KEY);
      return;
    }
  }
  await area.set({ [START_FAILURE_ISOLATION_KEY]: map });
}

export async function markStartFailureIsolation(
  taskId: string,
  reason: string,
  engine?: string
): Promise<void> {
  if (!taskId) return;
  const map = await readMap();
  map[taskId] = {
    taskId,
    reason,
    engine,
    updatedAt: Date.now(),
  };
  await writeMap(map);
}

export async function clearStartFailureIsolation(taskId: string): Promise<void> {
  if (!taskId) return;
  const map = await readMap();
  if (!(taskId in map)) return;
  delete map[taskId];
  await writeMap(map);
}

export async function getStartFailureIsolation(
  taskId: string
): Promise<IsolatedStartFailure | undefined> {
  const map = await readMap();
  return map[taskId];
}

export async function listStartFailureIsolations(): Promise<IsolatedStartFailure[]> {
  return Object.values(await readMap());
}

export async function loadStartFailureIsolationMap(): Promise<IsolationMap> {
  return readMap();
}

export async function resetStartFailureIsolationForTests(): Promise<void> {
  await writeMap({});
}
