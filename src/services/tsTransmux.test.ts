import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createDecipheriv } from "node:crypto";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { childBoxes, parseBoxes, readU32 } from "./mp4Box";
import { transmuxTsToMp4 } from "./tsTransmux";

const root = "e2e/media/samples";
function fixture(subdir: string): Buffer<ArrayBuffer>[] {
  const dir = join(root, subdir);
  return readdirSync(dir).filter(name => name.endsWith(".ts")).sort().map(name => readFileSync(join(dir, name)));
}
async function* blobs(parts: Uint8Array<ArrayBuffer>[]) {
  for (const part of parts) yield new Blob([part]);
}
const ffmpeg = process.env.VD_TS_FFMPEG;
const ffprobe = process.env.VD_TS_FFPROBE;
// Samples are generated locally with npm run e2e:media:generate and are gitignored.
const hasSamples = ["s1-ts", "s4-ts-audio/0", "s4-ts-audio/1", "s5-ts-aes"].every(
  dir => existsSync(join(root, dir, "seg000.ts")),
);

function run(exe: string, args: string[]): string {
  const result = spawnSync(exe, ["-v", "error", ...args], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0 || result.stderr) throw new Error(String(result.error ?? result.stderr));
  return result.stdout;
}

describe("transmuxTsToMp4", () => {
  it.skipIf(!hasSamples).each([
    ["s1-ts", "video/mp4", 433],
    ["s4-ts-audio/0", "video/mp4", 150],
    ["s4-ts-audio/1", "audio/mp4", 283],
  ] as const)("retains all samples in %s and writes one init segment", async (dir, type, count) => {
    const output = await transmuxTsToMp4(blobs(fixture(dir)));
    expect(output.type).toBe(type);
    const bytes = new Uint8Array(await output.arrayBuffer());
    const boxes = parseBoxes(bytes);
    expect(boxes.filter(box => box.type === "moov")).toHaveLength(1);
    const counts = boxes.filter(box => box.type === "moof").map(moof => {
      const traf = childBoxes(bytes, moof).find(box => box.type === "traf")!;
      const trun = childBoxes(bytes, traf).find(box => box.type === "trun")!;
      return readU32(bytes, trun.start + trun.headerSize + 4);
    });
    expect(counts.reduce((sum, n) => sum + n, 0)).toBe(count);
  });

  it("rejects empty, unaligned and malformed TS without requiring fixtures", async () => {
    await expect(transmuxTsToMp4(blobs([]))).rejects.toThrow("未收到 TS 分片");
    await expect(transmuxTsToMp4(blobs([new Uint8Array(187)]))).rejects.toThrow("整包对齐");
    await expect(transmuxTsToMp4(blobs([new Uint8Array(188)]))).rejects.toThrow("同步字节");
  });

  it.skipIf(!hasSamples)("rejects encrypted TS and a damaged sync byte", async () => {
    await expect(transmuxTsToMp4(blobs(fixture("s5-ts-aes")))).rejects.toThrow(/整包对齐|同步字节|加密/);
    const [segment] = fixture("s1-ts");
    segment[188] = 0;
    await expect(transmuxTsToMp4(blobs([segment]))).rejects.toThrow("同步字节");
  });

  it.skipIf(!hasSamples)("rejects repeated timestamps and track layout changes", async () => {
    const [segment] = fixture("s1-ts");
    await expect(transmuxTsToMp4(blobs([segment, segment]))).rejects.toThrow(/分片 2.*不连续/);
    await expect(transmuxTsToMp4(blobs([segment, fixture("s4-ts-audio/1")[0]]))).rejects.toThrow(/分片 2.*轨道发生变化/);
  });

  it.skipIf(!hasSamples)("enforces limits, does not read oversized input and closes the iterator", async () => {
    const [segment] = fixture("s1-ts");
    let closed = false;
    class UnreadableBlob extends Blob {
      override async arrayBuffer(): Promise<ArrayBuffer> { throw new Error("should not read"); }
    }
    async function* oversized() {
      try { yield new UnreadableBlob([segment]); } finally { closed = true; }
    }
    await expect(transmuxTsToMp4(oversized(), { maxSegmentBytes: segment.length - 1 })).rejects.toThrow("输入字节上限");
    expect(closed).toBe(true);
    await expect(transmuxTsToMp4(blobs(fixture("s1-ts")), { maxTotalBytes: segment.length - 1 })).rejects.toThrow("输入字节上限");
    await expect(transmuxTsToMp4(blobs(fixture("s1-ts")), { maxSegments: 1 })).rejects.toThrow("数量上限");
    await expect(transmuxTsToMp4(blobs([]), { maxSegments: 0 })).rejects.toBeInstanceOf(RangeError);
  });

  it.skipIf(!hasSamples)("propagates abort and source failures without producing partial output", async () => {
    const abort = new AbortController();
    const [segment] = fixture("s1-ts");
    async function* source() {
      yield new Blob([segment]);
      abort.abort();
      yield new Blob([segment]);
    }
    await expect(transmuxTsToMp4(source(), { signal: abort.signal })).rejects.toMatchObject({ name: "AbortError" });
    const failure = new Error("source failed");
    async function* broken() { yield new Blob([segment]); throw failure; }
    await expect(transmuxTsToMp4(broken())).rejects.toMatchObject({ cause: failure });
  });

  it.skipIf(!ffmpeg || !ffprobe)("matches FFmpeg packet timing and decoded content, including shifted audio", async () => {
    expect(hasSamples, "请先运行 npm run e2e:media:generate").toBe(true);
    const dir = mkdtempSync(join(tmpdir(), "vd-ts-test-"));
    try {
      const compare = async (name: string, parts: Buffer<ArrayBuffer>[], kinds: string[]) => {
        const input = join(dir, `${name}.ts`);
        const output = join(dir, `${name}.mp4`);
        writeFileSync(input, Buffer.concat(parts));
        writeFileSync(output, Buffer.from(await (await transmuxTsToMp4(blobs(parts))).arrayBuffer()));
        const packets = (file: string, kind: string) => JSON.parse(run(ffprobe!, ["-select_streams", `${kind}:0`, "-show_packets", "-show_entries", "packet=pts_time,dts_time,duration_time", "-of", "json", file])).packets.map(
          (p: { pts_time: string; dts_time: string; duration_time: string }) => [+p.pts_time, +p.dts_time, +p.duration_time] as const,
        ) as [number, number, number][];
        const source = kinds.map(kind => packets(input, kind));
        const origin = Math.min(...source.map(track => track[0][1]));
        expect(origin, `${name} fixture has a nonzero TS clock origin`).toBeGreaterThan(1);
        const duration = (file: string) => Number(run(ffprobe!, ["-show_entries", "format=duration", "-of", "csv=p=0", file]).trim());
        // Keep the Edge E2E duration bound for the original assets. Synthetic
        // offsets can bias FFprobe's container estimate; check their exact packets below.
        if (!name.startsWith("shift")) {
          const outputDuration = duration(output);
          expect(Math.abs(outputDuration - duration(input)), `${name}: MP4 ${outputDuration}s`).toBeLessThan(0.1);
        }
        for (const [i, kind] of kinds.entries()) {
          const actual = packets(output, kind);
          expect(actual, `${name} ${kind} packet count`).toHaveLength(source[i].length);
          for (const [j, [pts, dts, packetDuration]] of source[i].entries()) {
            // FFprobe prints six decimals; allow two microseconds for print rounding.
            expect(Math.abs(actual[j][0] - (pts - origin)), `${name} ${kind} PTS ${j}`).toBeLessThan(0.000002);
            expect(Math.abs(actual[j][1] - (dts - origin)), `${name} ${kind} DTS ${j}`).toBeLessThan(0.000002);
            expect(actual[j][2], `${name} ${kind} duration ${j}`).toBe(packetDuration);
          }
          const frames = (file: string) => run(ffmpeg!, ["-xerror", "-i", file, "-map", `0:${kind}:0`, "-fps_mode", "passthrough", "-f", "framemd5", "-"])
            .split(/\r?\n/).filter(line => /^\d/.test(line)).map(line => line.split(",").at(-1)?.trim());
          expect(frames(output), `${name} ${kind} decoded samples`).toEqual(frames(input));
        }
        return input;
      };
      const input = await compare("s1", fixture("s1-ts"), ["v", "a"]);
      await compare("s4-video", fixture("s4-ts-audio/0"), ["v"]);
      await compare("s4-audio", fixture("s4-ts-audio/1"), ["a"]);
      const key = readFileSync(join(root, "s5-ts-aes", "key.bin"));
      await compare("s5", fixture("s5-ts-aes").map(bytes => {
        const iv = Buffer.alloc(16);
        iv[15] = 1;
        const decipher = createDecipheriv("aes-128-cbc", key, iv);
        return Buffer.concat([decipher.update(bytes), decipher.final()]);
      }), ["v", "a"]);
      for (const shift of [-0.25, 0.25]) {
        const shifted = join(dir, `shift${shift}.ts`);
        run(ffmpeg!, ["-xerror", "-i", input, "-itsoffset", String(shift), "-i", input, "-map", "0:v:0", "-map", "1:a:0", "-c", "copy", "-f", "mpegts", shifted]);
        await compare(`shift${shift}`, [readFileSync(shifted)], ["v", "a"]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
