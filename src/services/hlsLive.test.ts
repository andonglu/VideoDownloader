import { describe, expect, it } from "vitest";

import { parseHlsPlaylist } from "./hlsParser";
import {
  classifySnapshot,
  createRecordingState,
  describeKind,
  isRecordingActive,
  reduceRecordingState,
  refineKind,
  snapshotOf,
  type HlsPlaylistSnapshot,
} from "./hlsLive";

function snap(
  patch: Partial<HlsPlaylistSnapshot> = {}
): HlsPlaylistSnapshot {
  return {
    playlistUrl: "https://cdn.example.com/live/index.m3u8",
    mediaSequence: 0,
    discontinuitySequence: 0,
    uris: ["seg0.ts"],
    endList: false,
    fetchedAt: 1_700_000_000_000,
    ...patch,
  };
}

describe("播放列表类型识别", () => {
  it("五种输入分别得到 vod / event / live / vod / undetermined", () => {
    expect(
      classifySnapshot(snap({ declaredType: "VOD" }))
    ).toBe("vod");
    expect(
      classifySnapshot(snap({ declaredType: "EVENT" }))
    ).toBe("event");
    expect(
      classifySnapshot(snap({ declaredType: "LIVE" }))
    ).toBe("live");
    expect(classifySnapshot(snap({ endList: true }))).toBe(
      "vod"
    );
    expect(classifySnapshot(snap())).toBe(
      "undetermined"
    );
  });

  it("显式 LIVE / EVENT 即使带 ENDLIST 也保留原类型", () => {
    expect(
      classifySnapshot(
        snap({ declaredType: "LIVE", endList: true })
      )
    ).toBe("live");
    expect(
      classifySnapshot(
        snap({ declaredType: "EVENT", endList: true })
      )
    ).toBe("event");
  });

  it("从解析结果生成快照，保留完整 URI 列表", () => {
    const playlist = parseHlsPlaylist(
      `#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:12
#EXT-X-DISCONTINUITY-SEQUENCE:7
#EXT-X-PLAYLIST-TYPE:LIVE
#EXTINF:4.0,
seg12.ts
#EXT-X-DISCONTINUITY
#EXTINF:4.0,
seg13.ts
`,
      "https://cdn.example.com/live/index.m3u8"
    );

    const result = snapshotOf(playlist, 42);

    expect(result).toEqual({
      playlistUrl: "https://cdn.example.com/live/index.m3u8",
      declaredType: "LIVE",
      mediaSequence: 12,
      discontinuitySequence: 7,
      uris: [
        "https://cdn.example.com/live/seg12.ts",
        "https://cdn.example.com/live/seg13.ts",
      ],
      endList: false,
      fetchedAt: 42,
    });
  });

  it("Master 播放列表不能生成录制快照", () => {
    const playlist = parseHlsPlaylist(
      `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=1000000
720p.m3u8
`,
      "https://cdn.example.com/master.m3u8"
    );

    expect(() => snapshotOf(playlist)).toThrow(
      /Master 播放列表/
    );
  });
});

describe("观察收敛", () => {
  it("只在末尾追加 → event", () => {
    const first = snap({ uris: ["a.ts", "b.ts"] });
    const next = snap({
      uris: ["a.ts", "b.ts", "c.ts"],
      fetchedAt: 2,
    });

    expect(refineKind("undetermined", first, next)).toBe(
      "event"
    );
  });

  it("MEDIA-SEQUENCE 前进且旧分片消失 → live", () => {
    const first = snap({
      mediaSequence: 0,
      uris: ["a.ts", "b.ts", "c.ts"],
    });
    const next = snap({
      mediaSequence: 1,
      uris: ["b.ts", "c.ts", "d.ts"],
      fetchedAt: 2,
    });

    expect(refineKind("undetermined", first, next)).toBe(
      "live"
    );
  });

  it("仅 DISCONTINUITY-SEQUENCE 前进也判为 live", () => {
    const first = snap({ uris: ["a.ts", "b.ts"] });
    const next = snap({
      discontinuitySequence: 3,
      uris: ["a.ts", "b.ts"],
    });

    expect(refineKind("undetermined", first, next)).toBe(
      "live"
    );
  });

  it("已确定的 EVENT / LIVE 遇到无类型 ENDLIST 不被改写成 VOD", () => {
    const ended = snap({ endList: true });

    expect(refineKind("event", snap(), ended)).toBe(
      "event"
    );
    expect(refineKind("live", snap(), ended)).toBe("live");
  });

  it("无法区分时保持 undetermined", () => {
    expect(
      refineKind(
        "undetermined",
        snap({ uris: ["a.ts"] }),
        snap({ uris: ["a.ts"] })
      )
    ).toBe("undetermined");
  });
});

describe("录制状态机", () => {
  it("START：VOD 直接停止，LIVE / EVENT 进入 recording", () => {
    const vod = reduceRecordingState(createRecordingState(), {
      type: "START",
      snapshot: snap({ declaredType: "VOD" }),
    });
    expect(vod.phase).toBe("stopped");
    expect(vod.stopReason).toBe("vod");

    for (const declaredType of ["LIVE", "EVENT"] as const) {
      const state = reduceRecordingState(
        createRecordingState(),
        {
          type: "START",
          snapshot: snap({ declaredType }),
        }
      );
      expect(state.phase).toBe("recording");
      expect(isRecordingActive(state)).toBe(true);
    }
  });

  it("START：未明确类型先 observing，再按快照收敛", () => {
    let state = reduceRecordingState(createRecordingState(), {
      type: "START",
      snapshot: snap({ uris: ["a.ts"] }),
    });
    expect(state.phase).toBe("observing");
    expect(state.kind).toBe("undetermined");

    state = reduceRecordingState(state, {
      type: "SNAPSHOT",
      snapshot: snap({
        uris: ["a.ts", "b.ts"],
        fetchedAt: 2,
      }),
    });
    expect(state.phase).toBe("recording");
    expect(state.kind).toBe("event");
    expect(state.observations).toBe(2);
    expect(state.first?.uris).toEqual(["a.ts"]);
    expect(state.last?.uris).toEqual(["a.ts", "b.ts"]);
  });

  it("观察中窗口滚动 → recording / live", () => {
    let state = reduceRecordingState(createRecordingState(), {
      type: "START",
      snapshot: snap({
        mediaSequence: 5,
        uris: ["a.ts", "b.ts"],
      }),
    });

    state = reduceRecordingState(state, {
      type: "SNAPSHOT",
      snapshot: snap({
        mediaSequence: 6,
        uris: ["b.ts", "c.ts"],
        fetchedAt: 2,
      }),
    });

    expect(state.phase).toBe("recording");
    expect(state.kind).toBe("live");
  });

  it("录制中遇到 ENDLIST → stopped(endlist)，且保留原类型", () => {
    let state = reduceRecordingState(createRecordingState(), {
      type: "START",
      snapshot: snap({ declaredType: "LIVE" }),
    });

    state = reduceRecordingState(state, {
      type: "SNAPSHOT",
      snapshot: snap({
        declaredType: "LIVE",
        endList: true,
        fetchedAt: 2,
      }),
    });

    expect(state.phase).toBe("stopped");
    expect(state.stopReason).toBe("endlist");
    expect(state.kind).toBe("live");
  });

  it("STOP / ERROR / RESET 的迁移与终态免疫", () => {
    const recording = reduceRecordingState(
      createRecordingState(),
      {
        type: "START",
        snapshot: snap({ declaredType: "EVENT" }),
      }
    );

    const stopped = reduceRecordingState(recording, {
      type: "STOP",
    });
    expect(stopped.phase).toBe("stopped");
    expect(stopped.stopReason).toBe("user");
    expect(
      reduceRecordingState(stopped, {
        type: "SNAPSHOT",
        snapshot: snap({ fetchedAt: 9 }),
      })
    ).toBe(stopped);

    const failed = reduceRecordingState(recording, {
      type: "ERROR",
      error: "播放列表请求失败",
    });
    expect(failed.phase).toBe("failed");
    expect(failed.error).toBe("播放列表请求失败");
    expect(reduceRecordingState(failed, { type: "STOP" })).toBe(
      failed
    );

    const reset = reduceRecordingState(failed, {
      type: "RESET",
    });
    expect(reset).toEqual(createRecordingState());
  });

  it("终态可以用 START 重新开始，计数从头开始", () => {
    let state = reduceRecordingState(createRecordingState(), {
      type: "START",
      snapshot: snap({ declaredType: "LIVE" }),
    });
    state = reduceRecordingState(state, {
      type: "SNAPSHOT",
      snapshot: snap({ declaredType: "LIVE" }),
    });
    state = reduceRecordingState(state, { type: "STOP" });

    const restarted = reduceRecordingState(state, {
      type: "START",
      snapshot: snap({ declaredType: "LIVE" }),
    });
    expect(restarted.phase).toBe("recording");
    expect(restarted.stopReason).toBeUndefined();
    expect(restarted.observations).toBe(1);
  });
});

describe("类型描述", () => {
  it("四种类型都有中文描述", () => {
    expect(describeKind("vod")).toBe("点播");
    expect(describeKind("event")).toBe("事件列表（仅追加）");
    expect(describeKind("live")).toBe("直播（滚动窗口）");
    expect(describeKind("undetermined")).toBe("识别中");
  });
});

describe("暂停与继续", () => {
  it("PAUSE 进入 paused，RESUME 回到 recording", () => {
    let state = reduceRecordingState(createRecordingState(), {
      type: "START",
      snapshot: snap({ declaredType: "LIVE" }),
    });

    state = reduceRecordingState(state, { type: "PAUSE" });
    expect(state.phase).toBe("paused");
    expect(isRecordingActive(state)).toBe(false);

    state = reduceRecordingState(state, { type: "RESUME" });
    expect(state.phase).toBe("recording");
  });

  it("未明确类型暂停后继续回到 observing", () => {
    let state = reduceRecordingState(createRecordingState(), {
      type: "START",
      snapshot: snap(),
    });

    state = reduceRecordingState(state, { type: "PAUSE" });
    state = reduceRecordingState(state, { type: "RESUME" });

    expect(state.phase).toBe("observing");
  });

  it("终态不会被 PAUSE / RESUME 复活", () => {
    const stopped = reduceRecordingState(
      createRecordingState(),
      {
        type: "START",
        snapshot: snap({ declaredType: "VOD" }),
      }
    );

    expect(
      reduceRecordingState(stopped, { type: "RESUME" })
    ).toBe(stopped);
  });
});
