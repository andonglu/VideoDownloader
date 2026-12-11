/**
 * 无清单 MSE 分片的音视频流式复用（在 Offscreen 文档中执行）。
 *
 * 与 `trackMerge` 的弹窗内全量合并不同：两轨都按 HTTP 流读取，边读边把
 * box 写进 OPFS 暂存文件，任意时刻只驻留单块数据，因此上限只受档位配额约束，
 * 不再需要把整份音视频读进内存。
 *
 * 处理顺序：
 * 1. 分别探测两轨初始化段（ftyp + moov），读到 moov 即断开，只花几 KB；
 * 2. 由两轨初始化段重组文件头（与 `remuxFmp4` 逐字节一致）；
 * 3. 流式拷贝视频：跳过初始化段已写入的部分，其余 box 原样写入；
 * 4. 流式拷贝音轨：moof / sidx 缓冲改写 track_ID 后写入，mdat 等直接泵送。
 *
 * 只做 box 级重组，不转码、不引入 FFmpeg。
 */
import { boxType, concatBytes, readU32, readU64 } from "./mp4Box";
import { planRemuxHead, rewriteAudioSegment, type RemuxHead } from "./mp4Remux";

/** 初始化段读取上限：非 fMP4 输入不能无限缓冲，正常初始化段只有几 KB。 */
const INIT_MAX_BYTES = 16 * 1024 * 1024;

/** 单次读取 / 写入的块大小 */
const CHUNK_BYTES = 1024 * 1024;

const INCOMPLETE = "fMP4 容器数据不完整";

export type MergeTrackStage = "video" | "audio";

export interface MergeTracksProgress {
  stage: MergeTrackStage;
  received: number;
  total: number;
}

/** 按档位上限生成体积超限提示（弹窗会再按 UI 语言翻译）。 */
export function trackMergeLimitMessage(limitBytes: number): string {
  const label =
    limitBytes >= 1024 ** 3
      ? `${Number((limitBytes / 1024 ** 3).toFixed(2))} GiB`
      : `${Math.round(limitBytes / 1024 ** 2)} MiB`;

  return `音视频体积过大（上限 ${label}）`;
}

function missingInit(): Error {
  return new Error("仅支持 fMP4 分片的音视频合并：缺少 ftyp 或 moov 初始化段");
}

interface BoxHeader {
  type: string;
  /** box 总长度（含头部）；0 表示延伸到流末尾 */
  size: number;
  headerSize: number;
  header: Uint8Array;
}

/** 带缓冲的流读取器：按需拉取，只在需要时拷贝。 */
class ByteSource {
  private queue: Uint8Array[] = [];
  private buffered = 0;
  private ended = false;
  private received = 0;

  constructor(
    private readonly reader: ReadableStreamDefaultReader<Uint8Array>,
    private readonly total: number,
    private readonly onBytes: (received: number, total: number) => void
  ) {}

  private async pull(): Promise<boolean> {
    if (this.ended) return false;

    for (;;) {
      const { done, value } = await this.reader.read();

      if (done) {
        this.ended = true;
        return false;
      }

      if (!value || value.length === 0) continue;

      this.queue.push(value);
      this.buffered += value.length;
      this.received += value.length;
      this.onBytes(this.received, this.total);
      return true;
    }
  }

  private async fill(n: number): Promise<void> {
    while (this.buffered < n && !this.ended) await this.pull();
  }

  private drain(n: number): Uint8Array {
    const out = new Uint8Array(n);
    let filled = 0;

    while (filled < n) {
      const head = this.queue[0];
      const take = Math.min(n - filled, head.length);

      out.set(head.subarray(0, take), filled);
      filled += take;
      this.buffered -= take;

      if (take === head.length) this.queue.shift();
      else this.queue[0] = head.subarray(take);
    }

    return out;
  }

  /** 精确读取 n 字节；不足以完整读取时抛错（含干净 EOF）。 */
  async take(n: number): Promise<Uint8Array> {
    await this.fill(n);
    if (this.buffered < n) throw new Error(INCOMPLETE);
    return this.drain(n);
  }

  /** 精确读取 n 字节；干净 EOF 返回 null，读到一半断开抛错。 */
  async tryTake(n: number): Promise<Uint8Array | null> {
    await this.fill(n);
    if (this.buffered === 0) return null;
    if (this.buffered < n) throw new Error(INCOMPLETE);
    return this.drain(n);
  }

  async skip(n: number): Promise<void> {
    if (n <= 0) return;
    await this.fill(n);
    if (this.buffered < n) throw new Error(INCOMPLETE);
    this.drain(n);
  }

  /** 取下一块已到达的原始数据；流已结束返回 null。 */
  async nextChunk(): Promise<Uint8Array | null> {
    if (this.buffered === 0 && !(await this.pull())) return null;

    const head = this.queue.shift()!;
    this.buffered -= head.length;
    return head;
  }

  async close(): Promise<void> {
    try {
      await this.reader.cancel();
    } catch {
      // 已结束或已中断的流可能拒绝 cancel
    }
  }
}

async function openSource(
  url: string,
  limitBytes: number,
  onBytes: (received: number, total: number) => void
): Promise<ByteSource> {
  const response = await fetch(url, { credentials: "include" });

  if (!response.ok) throw new Error(`HTTP ${response.status}`);

  const declared = Number(response.headers.get("content-length")) || 0;

  if (declared > limitBytes) throw new Error(trackMergeLimitMessage(limitBytes));

  if (!response.body) throw new Error("该响应不支持流式读取，无法合并");

  return new ByteSource(response.body.getReader(), declared, onBytes);
}

/** 读取一个顶层 box 头；干净 EOF 返回 null。 */
async function readBoxHeader(source: ByteSource): Promise<BoxHeader | null> {
  const head = await source.tryTake(8);

  if (!head) return null;

  const size32 = readU32(head, 0);
  const type = boxType(head, 4);

  if (size32 === 1) {
    const ext = await source.take(8);
    const size = readU64(ext, 0);

    if (size < 16) throw new Error(`MP4 box「${type}」长度异常`);

    return { type, size, headerSize: 16, header: concatBytes([head, ext]) };
  }

  if (size32 !== 0 && size32 < 8) throw new Error(`MP4 box「${type}」长度异常`);

  return { type, size: size32, headerSize: 8, header: head };
}

/**
 * 探测初始化段：读到 moov 结束即断开，返回已读字节与原样拼接的初始化数据。
 *
 * consumed 用于随后跳过媒体流开头相同的一段，避免初始化 box 被写两次。
 */
async function readInit(
  url: string,
  limitBytes: number,
  onBytes: (received: number, total: number) => void
): Promise<{ bytes: Uint8Array; consumed: number }> {
  const source = await openSource(url, limitBytes, onBytes);

  try {
    const parts: Uint8Array[] = [];
    let consumed = 0;
    let sawFtyp = false;
    let sawMoov = false;

    while (!sawMoov) {
      if (consumed >= INIT_MAX_BYTES) throw missingInit();

      const box = await readBoxHeader(source);

      if (!box || box.size === 0 || box.size > INIT_MAX_BYTES) throw missingInit();
      if (box.type === "ftyp") sawFtyp = true;
      if (box.type === "moov") sawMoov = true;

      const payload = await source.take(box.size - box.headerSize);

      parts.push(box.header, payload);
      consumed += box.size;
    }

    if (!sawFtyp) throw missingInit();

    return { bytes: concatBytes(parts), consumed };
  } finally {
    await source.close();
  }
}

/**
 * 流式拷贝一轨媒体数据。
 *
 * skip 为该流开头已由初始化段写出的字节数；音轨的 moof / sidx 缓冲改写后写入，
 * 其余 box 直接透传。
 */
async function streamTrack(
  url: string,
  skip: number,
  stage: MergeTrackStage,
  idMap: Map<number, number>,
  limitBytes: number,
  write: (bytes: Uint8Array) => Promise<void>,
  onBytes: (received: number, total: number) => void
): Promise<void> {
  const source = await openSource(url, limitBytes, onBytes);

  try {
    await source.skip(skip);

    for (;;) {
      const box = await readBoxHeader(source);

      if (!box) break;

      if (box.type === "ftyp" || box.type === "moov") {
        await source.skip(box.size - box.headerSize);
        continue;
      }

      if (stage === "audio" && (box.type === "moof" || box.type === "sidx")) {
        if (box.size === 0) throw new Error(INCOMPLETE);

        const boxBytes = concatBytes([
          box.header,
          await source.take(box.size - box.headerSize),
        ]);

        for (const part of rewriteAudioSegment(boxBytes, idMap)) await write(part);
        continue;
      }

      await write(box.header);

      if (box.size === 0) {
        for (;;) {
          const chunk = await source.nextChunk();
          if (!chunk) break;
          await write(chunk);
        }
        break;
      }

      let remaining = box.size - box.headerSize;

      while (remaining > 0) {
        const chunk = await source.take(Math.min(remaining, CHUNK_BYTES));
        await write(chunk);
        remaining -= chunk.length;
      }
    }
  } finally {
    await source.close();
  }
}

export interface MergeTracksOptions {
  /** OPFS 暂存目录 */
  root: FileSystemDirectoryHandle;
  /** 暂存文件名（由调用方负责清理） */
  stageName: string;
  videoUrl: string;
  audioUrl: string;
  /** 输出体积上限（字节），按会员档位下发 */
  limitBytes: number;
  onProgress?: (progress: MergeTracksProgress) => void;
}

/**
 * 下载两条轨道并流式复用为单个 MP4，返回 OPFS 上的暂存文件。
 *
 * 失败时暂存文件不删除，由调用方决定清理时机（与流式保存一致）。
 */
export async function mergeTracksToFile(
  options: MergeTracksOptions
): Promise<File> {
  const { root, stageName, videoUrl, audioUrl, limitBytes } = options;
  const report = options.onProgress ?? (() => {});

  if (!Number.isSafeInteger(limitBytes) || limitBytes <= 0) {
    throw new Error("合并体积上限无效");
  }

  const video = await readInit(videoUrl, limitBytes, (received, total) =>
    report({ stage: "video", received, total })
  );

  const audio = await readInit(audioUrl, limitBytes, (received, total) =>
    report({ stage: "audio", received, total })
  );

  let head: RemuxHead;

  try {
    head = planRemuxHead(video.bytes, audio.bytes);
  } catch (error) {
    throw new Error(
      `仅支持 fMP4 分片的音视频合并：${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }

  const handle = await root.getFileHandle(stageName, { create: true });
  const stream = await handle.createWritable({ keepExistingData: false });

  let written = 0;

  const write = async (bytes: Uint8Array) => {
    written += bytes.byteLength;

    if (written > limitBytes) throw new Error(trackMergeLimitMessage(limitBytes));

    await stream.write(bytes as Uint8Array<ArrayBuffer>);
  };

  try {
    await write(head.bytes);

    await streamTrack(
      videoUrl,
      video.consumed,
      "video",
      head.idMap,
      limitBytes,
      write,
      (received, total) => report({ stage: "video", received, total })
    );

    await streamTrack(
      audioUrl,
      audio.consumed,
      "audio",
      head.idMap,
      limitBytes,
      write,
      (received, total) => report({ stage: "audio", received, total })
    );

    await stream.close();

    const file = await handle.getFile();

    if (file.size !== written) throw new Error("合并文件落盘字节数不符");

    return file;
  } catch (error) {
    // 关闭后已无法回滚；即使 abort 失败也保留原始错误，由调用方清理暂存文件。
    try {
      await stream.abort(error);
    } catch {
      // 已关闭或已出错的流可能拒绝 abort。
    }

    throw error;
  }
}
