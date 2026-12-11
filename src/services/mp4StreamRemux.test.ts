import { afterEach, describe, expect, it, vi } from "vitest";

import { remuxFmp4 } from "./mp4Remux";
import { mergeTracksToFile, type MergeTracksProgress } from "./mp4StreamRemux";

/** 写入大端 32 位整数 */
function writeU32(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

function u32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  writeU32(out, 0, value);
  return out;
}

function str(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);

  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }

  return out;
}

function box(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length);
  writeU32(out, 0, out.length);

  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);

  out.set(payload, 8);
  return out;
}

function ftyp(): Uint8Array {
  return box("ftyp", concat([str("iso5"), u32(512), str("iso5"), str("iso6")]));
}

function mvhd(nextTrackId: number): Uint8Array {
  const payload = new Uint8Array(100);
  writeU32(payload, 96, nextTrackId);
  return box("mvhd", payload);
}

function tkhd(trackId: number): Uint8Array {
  const payload = new Uint8Array(84);
  writeU32(payload, 12, trackId);
  return box("tkhd", payload);
}

function trak(trackId: number, marker: string): Uint8Array {
  return box("trak", concat([tkhd(trackId), box("mdia", str(marker))]));
}

function trex(trackId: number): Uint8Array {
  const payload = new Uint8Array(24);
  writeU32(payload, 4, trackId);
  return box("trex", payload);
}

function moov(trackIds: number[], traks: Uint8Array[]): Uint8Array {
  return box(
    "moov",
    concat([mvhd(trackIds.length + 1), ...traks, box("mvex", concat(trackIds.map(trex)))])
  );
}

function moof(trackId: number, sequence: number): Uint8Array {
  const tfhd = new Uint8Array(8);
  writeU32(tfhd, 4, trackId);

  const mfhd = new Uint8Array(8);
  writeU32(mfhd, 4, sequence);

  return box(
    "moof",
    concat([box("mfhd", mfhd), box("traf", concat([box("tfhd", tfhd), box("trun", str("run"))]))])
  );
}

function mdat(marker: string): Uint8Array {
  return box("mdat", str(marker));
}

const VIDEO = concat([
  ftyp(),
  moov([1], [trak(1, "video")]),
  moof(1, 1),
  mdat("v1"),
  moof(1, 2),
  mdat("v2"),
]);

const AUDIO = concat([
  ftyp(),
  moov([1], [trak(1, "audio")]),
  moof(1, 1),
  mdat("a1"),
  moof(1, 2),
  mdat("a2"),
  moof(1, 3),
  mdat("a3"),
]);

/** 把字节切得很碎，模拟网络分块到达，压测增量读取。 */
function responseOf(bytes: Uint8Array, chunk: number): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += chunk) {
        controller.enqueue(bytes.slice(offset, offset + chunk));
      }
      controller.close();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: { "content-length": String(bytes.length) },
  });
}

interface MemoryFile {
  chunks: Uint8Array[];
  size: number;
}

/** 内存版 OPFS 目录：只实现合并用到的三个方法。 */
function memoryRoot() {
  const files = new Map<string, MemoryFile>();

  const root = {
    async getFileHandle(name: string) {
      const file = files.get(name) ?? { chunks: [], size: 0 };
      files.set(name, file);

      return {
        async createWritable() {
          file.chunks = [];
          file.size = 0;

          return {
            async write(chunk: Uint8Array) {
              file.chunks.push(chunk.slice());
              file.size += chunk.length;
            },
            async close() {},
            async abort() {
              file.chunks = [];
              file.size = 0;
            },
          };
        },
        async getFile() {
          return { size: file.size } as File;
        },
      };
    },
  };

  return { root: root as unknown as FileSystemDirectoryHandle, files };
}

function stubFetch(map: { video: Uint8Array; audio: Uint8Array; chunk?: number }) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      responseOf(url.includes("audio") ? map.audio : map.video, map.chunk ?? 3)
    )
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

async function mergeFixture(limitBytes = 1024 * 1024) {
  const { root, files } = memoryRoot();
  const progress: MergeTracksProgress[] = [];

  const file = await mergeTracksToFile({
    root,
    stageName: "merge.mp4",
    videoUrl: "https://media.example/video.m4s",
    audioUrl: "https://media.example/audio.m4s",
    limitBytes,
    onProgress: (item) => progress.push(item),
  });

  const stored = files.get("merge.mp4")!;

  return { file, bytes: concat(stored.chunks), progress };
}

describe("流式音视频复用", () => {
  it("碎块读取的结果与全量复用逐字节一致", async () => {
    stubFetch({ video: VIDEO, audio: AUDIO, chunk: 3 });

    const { file, bytes } = await mergeFixture();

    const expected = remuxFmp4(VIDEO, AUDIO);

    expect(file.size).toBe(expected.length);
    expect(Array.from(bytes)).toEqual(Array.from(expected));
  });

  it("单字节分块也能正确重组", async () => {
    stubFetch({ video: VIDEO, audio: AUDIO, chunk: 1 });

    const { bytes } = await mergeFixture();

    expect(Array.from(bytes)).toEqual(Array.from(remuxFmp4(VIDEO, AUDIO)));
  });

  it("依次上报视频与音频进度", async () => {
    stubFetch({ video: VIDEO, audio: AUDIO, chunk: 4 });

    const { progress } = await mergeFixture();

    expect(progress.some((item) => item.stage === "video")).toBe(true);
    expect(progress.some((item) => item.stage === "audio")).toBe(true);
    expect(progress.at(-1)?.stage).toBe("audio");
  });

  it("写入超过上限时中止并提示上限", async () => {
    stubFetch({ video: VIDEO, audio: AUDIO });

    await expect(
      mergeFixture(remuxFmp4(VIDEO, AUDIO).length - 1)
    ).rejects.toThrow(/音视频体积过大/);
  });

  it("声明体积超过上限时直接拒绝，不开始下载", async () => {
    stubFetch({ video: VIDEO, audio: AUDIO });

    await expect(mergeFixture(8)).rejects.toThrow(/音视频体积过大/);
  });

  it("非 fMP4 输入给出可读错误", async () => {
    const garbage = str("not an fmp4 file at all, just plain bytes");

    stubFetch({ video: garbage, audio: garbage });

    await expect(mergeFixture()).rejects.toThrow(/仅支持 fMP4 分片的音视频合并/);
  });
});