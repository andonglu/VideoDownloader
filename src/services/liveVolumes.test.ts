import { describe, expect, it } from "vitest";
import {
  cloneLiveVolumes,
  createLiveVolume,
  liveVolumeFilename,
  liveVolumeForcedCut,
  liveVolumeSealReason,
  normalizeLiveVolumeSettings,
  sealLiveVolumeTail,
  trimLiveVolumes,
  type StoredLiveVolume,
} from "./liveVolumes";
import { identityKey, type HlsLiveSegmentRecord } from "./hlsLiveSegments";
import { liveTaskFromRecord, type StoredLiveTask } from "../types/liveStorage";

const playlistUrl = "https://example.com/live.m3u8";

function segmentRecord(sequence: number, options: {
  duration?: number;
  gap?: boolean;
  discontinuitySequence?: number;
  map?: { uri: string };
} = {}): HlsLiveSegmentRecord {
  const uri = `https://example.com/${sequence}.ts`;
  const discontinuitySequence = options.discontinuitySequence ?? 0;
  return {
    identity: { playlistUrl, trackKey: "", discontinuitySequence, mediaSequence: sequence },
    uri,
    firstSeenAt: 0,
    fragment: { uri },
    segment: {
      sequence, uri, title: "", duration: options.duration ?? 4,
      discontinuity: false, discontinuitySequence, gap: options.gap ?? false,
      ...(options.map ? { map: options.map } : {}),
    },
  };
}

describe("normalizeLiveVolumeSettings", () => {
  it("缺省关闭，保留 2GiB / 30min 默认阈值", () => {
    expect(normalizeLiveVolumeSettings(undefined)).toEqual({ enabled: false, maxBytesMiB: 2048, maxDurationMin: 30 });
    expect(normalizeLiveVolumeSettings({})).toEqual({ enabled: false, maxBytesMiB: 2048, maxDurationMin: 30 });
  });

  it("阈值钳位到 64MiB–8GiB 与 1–180min，非法值回退默认", () => {
    expect(normalizeLiveVolumeSettings({ maxBytesMiB: 1, maxDurationMin: 0 }))
      .toMatchObject({ maxBytesMiB: 64, maxDurationMin: 1 });
    expect(normalizeLiveVolumeSettings({ maxBytesMiB: 99999, maxDurationMin: 99999 }))
      .toMatchObject({ maxBytesMiB: 8192, maxDurationMin: 180 });
    expect(normalizeLiveVolumeSettings({ maxBytesMiB: Number.NaN, maxDurationMin: "30" }))
      .toMatchObject({ maxBytesMiB: 2048, maxDurationMin: 30 });
    expect(normalizeLiveVolumeSettings({ maxBytesMiB: 100.6 })).toMatchObject({ maxBytesMiB: 101 });
  });

  it("仅显式 true 启用分卷", () => {
    expect(normalizeLiveVolumeSettings({ enabled: false }).enabled).toBe(false);
    expect(normalizeLiveVolumeSettings({ enabled: true }).enabled).toBe(true);
    expect(normalizeLiveVolumeSettings({ enabled: "true" }).enabled).toBe(false);
    expect(normalizeLiveVolumeSettings({ maxDurationMin: 1 }).enabled).toBe(false);
  });
});

describe("liveVolumeSealReason", () => {
  const settings = normalizeLiveVolumeSettings({ maxBytesMiB: 64, maxDurationMin: 1 });

  it("未达阈值不封卷", () => {
    const volume = { ...createLiveVolume(1), bytes: 64 * 1024 * 1024 - 1, duration: 59 };
    expect(liveVolumeSealReason(volume, settings)).toBeUndefined();
  });

  it("达到任一阈值即封卷，字节优先于时长", () => {
    expect(liveVolumeSealReason({ ...createLiveVolume(1), bytes: 64 * 1024 * 1024 }, settings)).toBe("bytes");
    expect(liveVolumeSealReason({ ...createLiveVolume(1), duration: 60 }, settings)).toBe("duration");
    expect(liveVolumeSealReason({ ...createLiveVolume(1), bytes: 64 * 1024 * 1024, duration: 60 }, settings)).toBe("bytes");
  });
});

describe("liveVolumeForcedCut", () => {
  it("首个分片不切卷", () => {
    expect(liveVolumeForcedCut(undefined, segmentRecord(0))).toBeUndefined();
  });

  it("EXT-X-MAP 变化强制切卷（init）", () => {
    const previous = segmentRecord(0, { map: { uri: "init-a.mp4" } });
    expect(liveVolumeForcedCut(previous, segmentRecord(1, { map: { uri: "init-b.mp4" } }))).toBe("init");
    expect(liveVolumeForcedCut(previous, segmentRecord(1))).toBe("init");
  });

  it("discontinuity 序号变化强制切卷", () => {
    expect(liveVolumeForcedCut(segmentRecord(0), segmentRecord(1, { discontinuitySequence: 1 }))).toBe("discontinuity");
  });

  it("gap 仅记录不切卷；连续分片不切卷", () => {
    expect(liveVolumeForcedCut(segmentRecord(0), segmentRecord(1, { gap: true }))).toBeUndefined();
    expect(liveVolumeForcedCut(segmentRecord(0), segmentRecord(1))).toBeUndefined();
  });
});

describe("sealLiveVolumeTail", () => {
  it("空的未封末卷直接丢弃", () => {
    const volumes = [createLiveVolume(1)];
    sealLiveVolumeTail(volumes);
    expect(volumes).toEqual([]);
  });

  it("非空末卷封 stop；已封卷不变", () => {
    const tail = { ...createLiveVolume(1), segmentKeys: ["k"], bytes: 10 };
    const volumes = [tail];
    sealLiveVolumeTail(volumes);
    expect(tail.sealReason).toBe("stop");
    sealLiveVolumeTail(volumes);
    expect(tail.sealReason).toBe("stop");
    const sealed = { ...createLiveVolume(2), segmentKeys: ["k2"], bytes: 5, sealReason: "bytes" as const };
    sealLiveVolumeTail([sealed]);
    expect(sealed.sealReason).toBe("bytes");
  });
});

describe("trimLiveVolumes", () => {
  const settings = normalizeLiveVolumeSettings({ maxBytesMiB: 64, maxDurationMin: 1 });

  it("按真正落库的分片裁剪并重算字节 / 时长 / gap", () => {
    const records = [segmentRecord(0, { duration: 4 }), segmentRecord(1, { duration: 6, gap: true }), segmentRecord(2, { duration: 5 })];
    const keys = records.map((record) => identityKey(record.identity));
    const volume: StoredLiveVolume = {
      ...createLiveVolume(1), segmentKeys: keys, bytes: 999, duration: 999, gaps: 0, sealReason: "stop",
    };
    const saved = new Map([[keys[0], 100], [keys[2], 200]]);
    const trimmed = trimLiveVolumes([volume], records, saved);
    expect(trimmed).toHaveLength(1);
    expect(trimmed[0]).toMatchObject({ segmentKeys: [keys[0], keys[2]], bytes: 300, duration: 9, gaps: 0, sealReason: "stop" });
  });

  it("丢弃裁剪后为空的未保存卷，保留已保存空卷的回执", () => {
    const records = [segmentRecord(0)];
    const key = identityKey(records[0].identity);
    const saved = new Map<string, number>();
    const empty: StoredLiveVolume = { ...createLiveVolume(1), segmentKeys: [key], bytes: 10 };
    const receipt: StoredLiveVolume = {
      ...createLiveVolume(2), segmentKeys: [key], bytes: 10, sealReason: "bytes",
      export: { status: "saved", filename: "a-v2.ts", bytes: 10, updatedAt: 1 },
    };
    const trimmed = trimLiveVolumes([empty, receipt], records, saved);
    expect(trimmed).toHaveLength(1);
    expect(trimmed[0].ordinal).toBe(2);
    expect(trimmed[0].export?.status).toBe("saved");
  });

  it("裁剪后封住未封末卷", () => {
    const records = [segmentRecord(0)];
    const key = identityKey(records[0].identity);
    const volume = { ...createLiveVolume(1), segmentKeys: [key], bytes: 10 };
    const trimmed = trimLiveVolumes([volume], records, new Map([[key, 10]]));
    expect(trimmed[0].sealReason).toBe("stop");
    expect(liveVolumeSealReason(trimmed[0], settings)).toBeUndefined();
  });
});

describe("liveVolumeFilename", () => {
  it("在扩展名前插入卷序号", () => {
    expect(liveVolumeFilename("直播.mp4", 2)).toBe("直播-v2.mp4");
    expect(liveVolumeFilename("live.tar.ts", 10)).toBe("live.tar-v10.ts");
    expect(liveVolumeFilename("noext", 1)).toBe("noext-v1");
  });
});

describe("cloneLiveVolumes", () => {
  it("深拷贝分片键与导出状态，互不影响", () => {
    const volume: StoredLiveVolume = {
      ...createLiveVolume(1), segmentKeys: ["a"], bytes: 1,
      export: { status: "saved", filename: "a.ts", bytes: 1, updatedAt: 1 },
    };
    const cloned = cloneLiveVolumes([volume]);
    cloned[0].segmentKeys.push("b");
    cloned[0].export!.status = "failed";
    expect(volume.segmentKeys).toEqual(["a"]);
    expect(volume.export?.status).toBe("saved");
  });
});

describe("直播分卷存储兼容", () => {
  function stored(volumes?: StoredLiveVolume[]): StoredLiveTask {
    return {
      taskId: "live", sourceUrl: playlistUrl, playlistUrl, variantUri: null,
      status: "stopped", kind: "live", recording: { phase: "stopped", kind: "live", observations: 1 },
      video: {
        label: "视频", playlistUrl, trackKey: "", initType: "init", mediaType: "media",
        segments: 0, bytes: 0, index: { version: 1, trackKey: "", updatedAt: 0, records: [] },
      },
      segments: 0, audioSegments: 0, bytes: 0, lastMediaSequence: 0,
      refreshes: 1, retries: 0, hasAudio: false, startedAt: 0, updatedAt: 0,
      ...(volumes ? { volumes, volumeSettings: normalizeLiveVolumeSettings({ maxBytesMiB: 64 }) } : {}),
    };
  }

  it("旧任务无卷字段时保持单卷兼容", () => {
    const record = stored();
    const task = liveTaskFromRecord(record);
    expect(task.volumes).toBeUndefined();
    expect(task.volumeSettings).toBeUndefined();
  });

  it("卷快照往返一致，saving 恢复为待确认", () => {
    const volumes: StoredLiveVolume[] = [
      { ...createLiveVolume(1), segmentKeys: ["a"], bytes: 10, sealReason: "bytes",
        export: { status: "saving", streamStage: "x.ts", updatedAt: 1 } },
      { ...createLiveVolume(2), segmentKeys: ["b"], bytes: 20, sealReason: "stop",
        export: { status: "saved", filename: "live-v2.ts", bytes: 20, updatedAt: 2 } },
    ];
    const task = liveTaskFromRecord(stored(volumes));
    expect(task.volumes?.[0].export?.status).toBe("unknown");
    expect(task.volumes?.[1].export?.status).toBe("saved");
    expect(task.volumeSettings?.maxBytesMiB).toBe(64);
    // 视图与存储快照相互隔离：改写视图不回写存储记录。
    task.volumes![1].segmentKeys.push("c");
    task.volumes![1].export!.status = "failed";
    expect(volumes[1].segmentKeys).toEqual(["b"]);
    expect(volumes[1].export?.status).toBe("saved");
  });
});