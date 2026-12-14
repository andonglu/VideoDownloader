import { describe, expect, it } from "vitest";

import {
  filenameStemPayload,
  isSuggestedFilenameStem,
} from "./filenameSource";

describe("命名来源判定", () => {
  it("未编辑（含空白草稿）视为建议名", () => {
    expect(isSuggestedFilenameStem(undefined)).toBe(true);
    expect(isSuggestedFilenameStem(null)).toBe(true);
    expect(isSuggestedFilenameStem("")).toBe(true);
    expect(isSuggestedFilenameStem("   ")).toBe(true);
  });

  it("用户输入过文件名视为手动名", () => {
    expect(isSuggestedFilenameStem("我的视频")).toBe(false);
    expect(isSuggestedFilenameStem(" 我的视频 ")).toBe(false);
  });
});

describe("START_* 命名标记（C-H）", () => {
  it("建议名带 true，后台按规则解析", () => {
    expect(filenameStemPayload("直播建议名", true)).toEqual({
      filenameStem: "直播建议名",
      filenameStemIsSuggested: true,
    });
  });

  it("手改名带 false，规则只提供目录", () => {
    expect(filenameStemPayload("手改的名字", false)).toEqual({
      filenameStem: "手改的名字",
      filenameStemIsSuggested: false,
    });
  });

  it("文件名为空时不附带误导性标记", () => {
    expect(filenameStemPayload("", true)).toEqual({});
    expect(filenameStemPayload("   ", false)).toEqual({});
    expect(filenameStemPayload(undefined, true)).toEqual({});
  });
});
