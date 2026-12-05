/**
 * HLS 分片持久化存储（IndexedDB）。
 *
 * 职责：把已经下载成功的分片与任务摘要落到 IndexedDB，
 * 使分片不再只存在于内存中，并可在 Popup 关闭、扩展重载后重新读取。
 *
 * 不负责：网络请求、分片合并、文件落盘。
 */
import type {
  HlsStorageTask,
  StoredHlsSegment,
} from "../types/download";
import type { StoredLiveTask } from "../types/liveStorage";
import type { StoredDirectTask } from "../types/directStorage";
import type { StoredDashTask } from "../types/dashStorage";
import { throwIfE2eIdbDeleteFail } from "./e2eIdbDeleteHook";

const DB_NAME = "video-downloader-hls";

/**
 * 数据库版本。
 *
 * v1 → v2（V0.2.5-D2）：仅在任务记录中追加可恢复字段（分片计划、状态、
 * 来源地址等）。对象存储与主键未变，因此升级不会重建或丢失已有数据；
 * 旧记录缺少新字段时由恢复逻辑退化为「仅可合并 / 导出」。
 *
 * v2 → v3（V0.3.2-D）：新增 `liveTasks` store 存放直播录制任务。
 * 与 HLS VOD 任务分开，避免恢复流程按 VOD 语义解析直播记录。
 * 已有 store 与数据不动。
 *
 * v3 → v4：新增 `directTasks` store 存放普通文件下载任务。
 * 不混入 `tasks`，以免 VOD 恢复把文件记录当成播放列表解析。
 *
 * v4 → v5：新增 `dashTasks` store 存放 DASH 任务快照（含合并 / 导出状态）。
 * 不混入 `tasks`，以免 HLS 恢复把 MPD 当成 M3U8 解析。
 */
const DB_VERSION = 5;
const TASK_STORE = "tasks";
const LIVE_TASK_STORE = "liveTasks";
const DIRECT_TASK_STORE = "directTasks";
const DASH_TASK_STORE = "dashTasks";
const SEGMENT_STORE = "segments";
const TASK_ID_INDEX = "taskId";

let dbPromise: Promise<IDBDatabase> | null = null;

function openDatabase(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;

      if (!db.objectStoreNames.contains(TASK_STORE)) {
        db.createObjectStore(TASK_STORE, {
          keyPath: "taskId",
        });
      }

      if (!db.objectStoreNames.contains(LIVE_TASK_STORE)) {
        db.createObjectStore(LIVE_TASK_STORE, {
          keyPath: "taskId",
        });
      }

      if (!db.objectStoreNames.contains(DIRECT_TASK_STORE)) {
        db.createObjectStore(DIRECT_TASK_STORE, {
          keyPath: "taskId",
        });
      }

      if (!db.objectStoreNames.contains(DASH_TASK_STORE)) {
        db.createObjectStore(DASH_TASK_STORE, {
          keyPath: "taskId",
        });
      }

      if (!db.objectStoreNames.contains(SEGMENT_STORE)) {
        const store = db.createObjectStore(SEGMENT_STORE, {
          keyPath: ["taskId", "type", "index"],
        });

        store.createIndex(TASK_ID_INDEX, "taskId", {
          unique: false,
        });
      }
    };

    request.onblocked = () => {
      // 仍有旧版本连接占用时升级会被阻塞，关闭旧连接后即可继续
      console.warn("[hlsStorage] 数据库升级被占用连接阻塞");
    };

    request.onsuccess = () => {
      const db = request.result;

      // 其他上下文请求升级时主动让出连接，避免升级被永久阻塞
      db.onversionchange = () => db.close();

      resolve(db);
    };

    request.onerror = () => {
      dbPromise = null;
      reject(request.error);
    };
  });

  return dbPromise;
}

function requestToPromise<T>(
  request: IDBRequest<T>
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(
  transaction: IDBTransaction
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

/**
 * 分片序号比较：兼容旧任务的数字下标与直播录制的字符串身份键。
 * 同一任务内不会混用两种类型，这里给出确定顺序即可。
 */
export function compareSegmentIndex(
  a: number | string,
  b: number | string
): number {
  if (typeof a === "number" && typeof b === "number") {
    return a - b;
  }
  if (typeof a === "string" && typeof b === "string") {
    return a.localeCompare(b);
  }

  return typeof a === "number" ? -1 : 1;
}

/** 初始化段排在最前，其余按序号升序 */
function sortSegments(
  segments: StoredHlsSegment[]
): StoredHlsSegment[] {
  return segments.sort((a, b) => {
    if (a.type !== b.type) {
      return a.type === "init" ? -1 : 1;
    }

    return compareSegmentIndex(a.index, b.index);
  });
}

/** 批量写入分片；同一 [taskId, type, index] 会被覆盖 */
export async function saveSegments(
  segments: StoredHlsSegment[]
): Promise<void> {
  if (segments.length === 0) return;

  const db = await openDatabase();
  const transaction = db.transaction(
    SEGMENT_STORE,
    "readwrite"
  );
  const store = transaction.objectStore(SEGMENT_STORE);

  for (const segment of segments) {
    store.put(segment);
  }

  await transactionDone(transaction);
}

/** 读取某任务的全部分片（初始化段在前，媒体分片按序） */
export async function getSegments(
  taskId: string
): Promise<StoredHlsSegment[]> {
  const db = await openDatabase();
  const transaction = db.transaction(
    SEGMENT_STORE,
    "readonly"
  );

  const index = transaction
    .objectStore(SEGMENT_STORE)
    .index(TASK_ID_INDEX);

  const segments = await requestToPromise<
    StoredHlsSegment[]
  >(index.getAll(taskId));

  return sortSegments(segments);
}

export async function getSegment(
  taskId: string, type: StoredHlsSegment["type"], index: number | string
): Promise<StoredHlsSegment | undefined> {
  const db = await openDatabase();
  const store = db.transaction(SEGMENT_STORE, "readonly").objectStore(SEGMENT_STORE);
  return requestToPromise<StoredHlsSegment | undefined>(store.get([taskId, type, index]));
}

/** 某任务的分片数量 */
export async function countSegments(
  taskId: string
): Promise<number> {
  const db = await openDatabase();
  const transaction = db.transaction(
    SEGMENT_STORE,
    "readonly"
  );

  const index = transaction
    .objectStore(SEGMENT_STORE)
    .index(TASK_ID_INDEX);

  return requestToPromise<number>(index.count(taskId));
}

/**
 * 某任务已持久化分片的字节总数。
 *
 * 使用游标累加 size，避免把所有 Blob 读入内存。
 */
export async function getStoredBytes(
  taskId: string
): Promise<number> {
  const db = await openDatabase();
  const transaction = db.transaction(
    SEGMENT_STORE,
    "readonly"
  );

  const index = transaction
    .objectStore(SEGMENT_STORE)
    .index(TASK_ID_INDEX);

  return new Promise<number>((resolve, reject) => {
    let total = 0;
    const request = index.openCursor(taskId);

    request.onsuccess = () => {
      const cursor = request.result;

      if (!cursor) {
        resolve(total);
        return;
      }

      total += (cursor.value as StoredHlsSegment).size;
      cursor.continue();
    };

    request.onerror = () => reject(request.error);
  });
}

/** 写入 / 更新任务摘要 */
export async function putTask(
  task: HlsStorageTask
): Promise<void> {
  const db = await openDatabase();
  const transaction = db.transaction(
    TASK_STORE,
    "readwrite"
  );

  transaction.objectStore(TASK_STORE).put(task);

  await transactionDone(transaction);
}

export async function getTask(
  taskId: string
): Promise<HlsStorageTask | undefined> {
  const db = await openDatabase();
  const transaction = db.transaction(
    TASK_STORE,
    "readonly"
  );

  return requestToPromise<HlsStorageTask | undefined>(
    transaction.objectStore(TASK_STORE).get(taskId)
  );
}

export async function listTasks(): Promise<HlsStorageTask[]> {
  const db = await openDatabase();
  const transaction = db.transaction(
    TASK_STORE,
    "readonly"
  );

  return requestToPromise<HlsStorageTask[]>(
    transaction.objectStore(TASK_STORE).getAll()
  );
}

// ---------- 直播录制任务（与 HLS VOD 任务分开） ----------

export async function putLiveTask(
  task: StoredLiveTask
): Promise<void> {
  const db = await openDatabase();
  const transaction = db.transaction(
    LIVE_TASK_STORE,
    "readwrite"
  );

  transaction.objectStore(LIVE_TASK_STORE).put(task);

  await transactionDone(transaction);
}

export async function getLiveTask(
  taskId: string
): Promise<StoredLiveTask | undefined> {
  const db = await openDatabase();
  const transaction = db.transaction(
    LIVE_TASK_STORE,
    "readonly"
  );

  return requestToPromise<StoredLiveTask | undefined>(
    transaction.objectStore(LIVE_TASK_STORE).get(taskId)
  );
}

export async function listLiveTasks(): Promise<StoredLiveTask[]> {
  const db = await openDatabase();
  const transaction = db.transaction(
    LIVE_TASK_STORE,
    "readonly"
  );

  return requestToPromise<StoredLiveTask[]>(
    transaction.objectStore(LIVE_TASK_STORE).getAll()
  );
}

export async function deleteLiveTask(
  taskId: string
): Promise<void> {
  throwIfE2eIdbDeleteFail();
  const db = await openDatabase();
  const transaction = db.transaction(
    [LIVE_TASK_STORE, SEGMENT_STORE],
    "readwrite"
  );

  transaction.objectStore(LIVE_TASK_STORE).delete(taskId);

  const index = transaction
    .objectStore(SEGMENT_STORE)
    .index(TASK_ID_INDEX);

  const request = index.openKeyCursor(taskId);

  request.onsuccess = () => {
    const cursor = request.result;

    if (!cursor) return;

    transaction
      .objectStore(SEGMENT_STORE)
      .delete(cursor.primaryKey);

    cursor.continue();
  };

  await transactionDone(transaction);
}

// ---------- Direct 文件下载任务（与 HLS VOD / Live 分开） ----------

export async function putDirectTask(
  task: StoredDirectTask
): Promise<void> {
  const db = await openDatabase();
  const transaction = db.transaction(
    DIRECT_TASK_STORE,
    "readwrite"
  );

  transaction.objectStore(DIRECT_TASK_STORE).put(task);

  await transactionDone(transaction);
}

export async function getDirectTask(
  taskId: string
): Promise<StoredDirectTask | undefined> {
  const db = await openDatabase();
  const transaction = db.transaction(
    DIRECT_TASK_STORE,
    "readonly"
  );

  return requestToPromise<StoredDirectTask | undefined>(
    transaction.objectStore(DIRECT_TASK_STORE).get(taskId)
  );
}

export async function listDirectTasks(): Promise<StoredDirectTask[]> {
  const db = await openDatabase();
  const transaction = db.transaction(
    DIRECT_TASK_STORE,
    "readonly"
  );

  return requestToPromise<StoredDirectTask[]>(
    transaction.objectStore(DIRECT_TASK_STORE).getAll()
  );
}

export async function deleteDirectTask(
  taskId: string
): Promise<void> {
  throwIfE2eIdbDeleteFail();
  const db = await openDatabase();
  const transaction = db.transaction(
    DIRECT_TASK_STORE,
    "readwrite"
  );

  transaction.objectStore(DIRECT_TASK_STORE).delete(taskId);

  await transactionDone(transaction);
}


// ---------- DASH 任务（与 HLS VOD / Live / Direct 分开） ----------

export async function putDashTask(
  task: StoredDashTask
): Promise<void> {
  const db = await openDatabase();
  const transaction = db.transaction(
    DASH_TASK_STORE,
    "readwrite"
  );

  transaction.objectStore(DASH_TASK_STORE).put(task);

  await transactionDone(transaction);
}

export async function getDashTask(
  taskId: string
): Promise<StoredDashTask | undefined> {
  const db = await openDatabase();
  const transaction = db.transaction(
    DASH_TASK_STORE,
    "readonly"
  );

  return requestToPromise<StoredDashTask | undefined>(
    transaction.objectStore(DASH_TASK_STORE).get(taskId)
  );
}

export async function listDashTasks(): Promise<StoredDashTask[]> {
  const db = await openDatabase();
  const transaction = db.transaction(
    DASH_TASK_STORE,
    "readonly"
  );

  return requestToPromise<StoredDashTask[]>(
    transaction.objectStore(DASH_TASK_STORE).getAll()
  );
}

export async function deleteDashTask(
  taskId: string
): Promise<void> {
  throwIfE2eIdbDeleteFail();

  const db = await openDatabase();
  const transaction = db.transaction(
    [DASH_TASK_STORE, SEGMENT_STORE],
    "readwrite"
  );

  transaction.objectStore(DASH_TASK_STORE).delete(taskId);

  const index = transaction
    .objectStore(SEGMENT_STORE)
    .index(TASK_ID_INDEX);

  const request = index.openKeyCursor(taskId);

  request.onsuccess = () => {
    const cursor = request.result;

    if (!cursor) return;

    transaction
      .objectStore(SEGMENT_STORE)
      .delete(cursor.primaryKey);

    cursor.continue();
  };

  await transactionDone(transaction);
}

/**
 * 只删除分片，保留 dashTasks 记录（例如取消后仍要出现在历史里）。
 */
export async function deleteDashSegments(
  taskId: string
): Promise<void> {
  const db = await openDatabase();
  const transaction = db.transaction(
    SEGMENT_STORE,
    "readwrite"
  );

  const index = transaction
    .objectStore(SEGMENT_STORE)
    .index(TASK_ID_INDEX);

  const request = index.openKeyCursor(taskId);

  request.onsuccess = () => {
    const cursor = request.result;
    if (!cursor) return;
    transaction.objectStore(SEGMENT_STORE).delete(cursor.primaryKey);
    cursor.continue();
  };

  await transactionDone(transaction);
}

/** 删除任务摘要及其全部分片 */
export async function deleteTaskData(
  taskId: string
): Promise<void> {
  throwIfE2eIdbDeleteFail();
  const db = await openDatabase();
  const transaction = db.transaction(
    [TASK_STORE, SEGMENT_STORE],
    "readwrite"
  );

  transaction.objectStore(TASK_STORE).delete(taskId);

  const index = transaction
    .objectStore(SEGMENT_STORE)
    .index(TASK_ID_INDEX);

  const request = index.openKeyCursor(taskId);

  request.onsuccess = () => {
    const cursor = request.result;

    if (!cursor) return;

    transaction
      .objectStore(SEGMENT_STORE)
      .delete(cursor.primaryKey);

    cursor.continue();
  };

  await transactionDone(transaction);
}

/**
 * 删除指定前缀、且不在 keepIds 中的残留分片。
 *
 * DASH 现已有任务记录；启动时只清没有对应 `dashTasks` 记录的孤儿分片，
 * 以免把可恢复任务的分片删掉。
 * 返回删除的分片数量。
 */
export async function deleteSegmentsByTaskPrefix(
  prefix: string,
  keepIds?: ReadonlySet<string>
): Promise<number> {
  const db = await openDatabase();
  const transaction = db.transaction(
    SEGMENT_STORE,
    "readwrite"
  );
  const store = transaction.objectStore(SEGMENT_STORE);

  const request = store.index(TASK_ID_INDEX).openCursor();

  let removed = 0;

  request.onsuccess = () => {
    const cursor = request.result;

    if (!cursor) return;

    const value = cursor.value as StoredHlsSegment;

    if (
      value.taskId.startsWith(prefix) &&
      !keepIds?.has(value.taskId)
    ) {
      store.delete(cursor.primaryKey);
      removed += 1;
    }

    cursor.continue();
  };

  await transactionDone(transaction);

  return removed;
}

/**
 * 读取全部任务记录及其分片，供跨运行环境恢复使用。
 */
export async function loadRecoverableTasks(): Promise<
  { task: HlsStorageTask; segments: StoredHlsSegment[] }[]
> {
  const tasks = await listTasks();

  return Promise.all(
    tasks.map(async (task) => ({
      task,
      segments: await getSegments(task.taskId),
    }))
  );
}

/**
 * 关闭当前连接并清空缓存。
 *
 * 用于模拟 Popup 关闭 / 扩展重载后重新打开数据库的场景。
 */
export async function closeHlsStorage(): Promise<void> {
  if (!dbPromise) return;

  const db = await dbPromise.catch(() => null);

  db?.close();
  dbPromise = null;
}
