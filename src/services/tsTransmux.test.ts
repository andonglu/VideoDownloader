import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createDecipheriv } from "node:crypto";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { childBoxes, parseBoxes, readU32 } from "./mp4Box";
import { DEFAULT_MAX_SEGMENT_BYTES, DEFAULT_MAX_SEGMENTS, DEFAULT_MAX_INPUT_BYTES, DEFAULT_MAX_OUTPUT_BYTES, tsExportBudget, transmuxTsToMp4 } from "./tsTransmux";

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

const hasCompatibilitySamples = ["s1-ts-bframes", "s1-ts-no-aud"].every(
  dir => existsSync(join(root, dir, "seg000.ts")),
);

function pid(bytes: Buffer, at: number): number {
  return ((bytes[at + 1] & 31) << 8) | bytes[at + 2];
}

function pesOffset(bytes: Buffer, streamId: number, withDts = false): number {
  for (let at = 0; at < bytes.length; at += 188) {
    if (!(bytes[at + 1] & 0x40) || !(bytes[at + 3] & 0x10)) continue;
    const p = at + 4 + ((bytes[at + 3] & 0x20) ? 1 + bytes[at + 4] : 0);
    if (bytes.readUInt32BE(p) === (0x100 | streamId) && (!withDts || bytes[p + 7] >>> 6 === 3)) return p;
  }
  throw new Error(`PES ${streamId} not found`);
}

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

  it.skipIf(!hasSamples).each([0, 0x1000])("rejects missing PAT/PMT (PID %i)", async (tablePid) => {
    const [segment] = fixture("s1-ts"); // FFmpeg fixture uses PMT PID 0x1000.
    let found = false;
    for (let at = 0; at < segment.length; at += 188) {
      if (pid(segment, at) !== tablePid) continue;
      found = true;
      segment[at + 1] |= 0x1f;
      segment[at + 2] = 0xff; // map the table packets to null packets
    }
    expect(found).toBe(true);
    await expect(transmuxTsToMp4(blobs([segment]))).rejects.toThrow("缺少 PAT/PMT");
  });

  it.skipIf(!hasSamples)("rejects malformed PES length, timestamps and continuity before muxing", async () => {
    const [source] = fixture("s1-ts");
    const audio = pesOffset(source, 0xc0);
    const badLength = Buffer.from(source);
    badLength.writeUInt16BE(source.readUInt16BE(audio + 4) + 1, audio + 4);
    await expect(transmuxTsToMp4(blobs([badLength]))).rejects.toThrow("PES 长度不匹配");
    const badPts = Buffer.from(source);
    badPts[audio + 13] &= 0xfe;
    await expect(transmuxTsToMp4(blobs([badPts]))).rejects.toThrow("PES 时间戳字段无效");
    const badCounter = Buffer.from(source);
    const packet = audio - audio % 188;
    badCounter[packet + 3] ^= 1;
    await expect(transmuxTsToMp4(blobs([badCounter]))).rejects.toThrow("连续计数异常");
  });

  it("uses separate conservative defaults", () => {
    const MiB = 1024 * 1024;
    expect(DEFAULT_MAX_SEGMENT_BYTES).toBe(64 * MiB);
    expect(DEFAULT_MAX_INPUT_BYTES).toBe(512 * MiB);
    expect(DEFAULT_MAX_OUTPUT_BYTES).toBe(1024 * MiB);
    expect(DEFAULT_MAX_SEGMENTS).toBe(10_000);
    expect(tsExportBudget(undefined)).toEqual({ maxSegmentBytes: 64 * MiB, maxInputBytes: 512 * MiB, maxOutputBytes: 1024 * MiB });
    expect(tsExportBudget({ segment: 129, input: 2048, output: "2048" })).toEqual({ maxSegmentBytes: 64 * MiB, maxInputBytes: 2048 * MiB, maxOutputBytes: 1024 * MiB });
  });

  it.skipIf(!hasSamples)("accepts discontinuity_indicator with a continuity-counter jump", async () => {
    const [source] = fixture("s1-ts");
    const videoPid = 256;
    // First media packet already carries an adaptation field (PCR); mark discontinuity there.
    const withDisc = Buffer.from(source);
    const firstVideo = (() => {
      for (let at = 0; at < withDisc.length; at += 188) {
        if (pid(withDisc, at) === videoPid && (withDisc[at + 3] & 0x20) && withDisc[at + 4] > 0) return at;
      }
      throw new Error("video packet with adaptation field not found");
    })();
    withDisc[firstVideo + 5] |= 0x80;
    await expect(transmuxTsToMp4(blobs([withDisc]))).resolves.toBeInstanceOf(Blob);

    // Mid-stream PES start with AF: set discontinuity and jump CC, then renumber following video CCs.
    const jumped = Buffer.from(source);
    let target = -1;
    let seen = 0;
    for (let at = 0; at < jumped.length; at += 188) {
      if (pid(jumped, at) !== videoPid) continue;
      if (!(jumped[at + 1] & 0x40) || !(jumped[at + 3] & 0x20) || jumped[at + 4] === 0) continue;
      seen++;
      if (seen === 2) { target = at; break; }
    }
    expect(target).toBeGreaterThan(0);
    jumped[target + 5] |= 0x80;
    let cc = (jumped[target + 3] + 5) & 15;
    for (let at = target; at < jumped.length; at += 188) {
      if (pid(jumped, at) !== videoPid || !(jumped[at + 3] & 0x10)) continue;
      jumped[at + 3] = (jumped[at + 3] & 0xf0) | cc;
      cc = (cc + 1) & 15;
    }
    await expect(transmuxTsToMp4(blobs([jumped]))).resolves.toBeInstanceOf(Blob);

    // Same CC jump without discontinuity_indicator must still fail continuity checks.
    const noDisc = Buffer.from(jumped);
    noDisc[target + 5] &= ~0x80;
    await expect(transmuxTsToMp4(blobs([noDisc]))).rejects.toThrow("连续计数异常");
  });

  it.skipIf(!hasCompatibilitySamples)("rejects a decodable H.264 TS with no AUD", async () => {
    await expect(transmuxTsToMp4(blobs(fixture("s1-ts-no-aud")))).rejects.toThrow(/分片 1.*AUD/);
  });

  it.skipIf(!hasCompatibilitySamples)("rejects negative CTS explicitly on a real B-frame bitstream", async () => {
    const parts = fixture("s1-ts-bframes");
    const p = pesOffset(parts[0], 0xe0, true);
    const stamp = (at: number) => [...parts[0].subarray(at, at + 5)].reduce((value, byte, index) =>
      index === 0 ? (byte >>> 1) & 7 : index % 2 ? value * 256 + byte : value * 128 + (byte >>> 1), 0);
    expect(stamp(p + 9)).toBeGreaterThan(stamp(p + 14));
    const pts = Uint8Array.from(parts[0].subarray(p + 9, p + 14));
    const dts = parts[0].subarray(p + 14, p + 19);
    // Swap the timestamp values while preserving their PES field prefixes.
    parts[0].set(dts, p + 9);
    parts[0].set(pts, p + 14);
    parts[0][p + 9] |= 0x20;
    parts[0][p + 14] &= ~0x20;
    expect(stamp(p + 9)).toBeLessThan(stamp(p + 14));
    await expect(transmuxTsToMp4(blobs(parts))).rejects.toThrow(/分片 1.*负合成偏移.*保存原格式/);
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
    await expect(transmuxTsToMp4(blobs([segment, segment]), { maxInputBytes: segment.length })).rejects.toThrow("累计 TS 输入字节上限");
    await expect(transmuxTsToMp4(blobs([segment]), { maxOutputBytes: 1 })).rejects.toThrow("MP4 输出字节上限");
    await expect(transmuxTsToMp4(blobs(fixture("s1-ts")), { maxSegments: 1 })).rejects.toThrow("数量上限");
    await expect(transmuxTsToMp4(blobs([]), { maxSegments: 0 })).rejects.toBeInstanceOf(RangeError);
  });

  it("closes the source when cancelled during a Blob read", async () => {
    const abort = new AbortController();
    let started!: () => void;
    let finishRead!: (bytes: ArrayBuffer) => void;
    const reading = new Promise<void>(resolve => { started = resolve; });
    const read = new Promise<ArrayBuffer>(resolve => { finishRead = resolve; });
    let closed = false;
    class BlockedBlob extends Blob {
      override arrayBuffer(): Promise<ArrayBuffer> {
        started();
        return read;
      }
    }
    async function* source() {
      try { yield new BlockedBlob([new Uint8Array(188)]); } finally { closed = true; }
    }
    const output = transmuxTsToMp4(source(), { signal: abort.signal });
    await reading;
    abort.abort();
    finishRead(new ArrayBuffer(188));
    await expect(output).rejects.toBe(abort.signal.reason);
    expect(closed).toBe(true);
  });

  it.skipIf(!hasSamples)("yields to a cancellation event before pulling the next segment", async () => {
    const abort = new AbortController();
    const [segment] = fixture("s1-ts");
    let next = false;
    async function* source() {
      setTimeout(() => abort.abort(), 0);
      yield new Blob([segment]);
      next = true;
      yield new Blob([segment]);
    }
    await expect(transmuxTsToMp4(source(), { signal: abort.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(next).toBe(false);
  });

  it.skipIf(!hasSamples)("does not publish a complete MP4 when aborted as the last segment is processed", async () => {
    const abort = new AbortController();
    const reason = new DOMException("Cancelled after the last segment", "AbortError");
    const [segment] = fixture("s1-ts");
    let closed = false;
    async function* source() {
      try {
        yield new Blob([segment]);
        // The final next() reports done rather than delivering another Blob.
        abort.abort(reason);
      } finally {
        closed = true;
      }
    }
    await expect(transmuxTsToMp4(source(), { signal: abort.signal })).rejects.toBe(reason);
    expect(closed).toBe(true);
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
        if (name === "bframes") {
          expect(source[0].some(([pts, dts]) => pts > dts)).toBe(true);
          expect(source[0].some(([pts], i, track) => i > 0 && pts < track[i - 1][0])).toBe(true);
          expect(source[0].every(([pts, dts]) => pts >= dts)).toBe(true);
        }
        const codecs = (file: string) => JSON.parse(run(ffprobe!, ["-show_entries", "stream=codec_name", "-of", "json", file])).streams
          .map(({ codec_name }: { codec_name: string }) => codec_name).sort();
        expect(codecs(output)).toEqual(codecs(input));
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
      expect(hasCompatibilitySamples, "请先运行 npm run e2e:media:generate").toBe(true);
      await compare("bframes", fixture("s1-ts-bframes"), ["v", "a"]);
      const noAud = join(dir, "no-aud.ts");
      writeFileSync(noAud, Buffer.concat(fixture("s1-ts-no-aud")));
      run(ffmpeg!, ["-xerror", "-i", noAud, "-map", "0:v:0", "-map", "0:a:0", "-f", "null", "-"]);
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
