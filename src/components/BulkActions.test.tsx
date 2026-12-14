import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { BulkActionBar, BulkResultSummary } from "./BulkActions";
import type { BulkFailure, BulkOutcome } from "../services/bulkSelection";

function failure(patch: Partial<BulkFailure> = {}): BulkFailure {
  return {
    key: "1:https://cdn.test/live.m3u8",
    tabId: 1,
    url: "https://cdn.test/live.m3u8",
    kind: "live",
    item: {
      url: "https://cdn.test/live.m3u8",
      kind: "live",
      filenameStem: "live",
    },
    error: "该功能需要会员，请在弹窗的「会员」面板激活或升级密钥。",
    code: "LICENSE_REQUIRED",
    ...patch,
  };
}

function outcome(patch: Partial<BulkOutcome> = {}): BulkOutcome {
  return { created: 3, reused: 1, failed: [failure()], merged: 0, ...patch };
}

describe("批量操作条", () => {
  it("分别显示点播与直播计数，并按可见结果切换全选文案", () => {
    const html = renderToStaticMarkup(
      <BulkActionBar
        vodCount={3}
        liveCount={2}
        selectableCount={5}
        allVisibleSelected={false}
        busy={false}
        onToggleSelectAll={vi.fn()}
        onDownload={vi.fn()}
        onClear={vi.fn()}
      />
    );

    expect(html).toContain("已选 ");
    expect(html).toContain("点播 ");
    expect(html).toContain(" · 直播 ");
    expect(html).toContain("全选");
    expect(html).toContain("下载所选");
    expect(html).toContain("取消选择");
  });

  it("没有可见候选且未选择时不渲染操作条", () => {
    const html = renderToStaticMarkup(
      <BulkActionBar
        vodCount={0}
        liveCount={0}
        selectableCount={0}
        allVisibleSelected={false}
        busy={false}
        onToggleSelectAll={vi.fn()}
        onDownload={vi.fn()}
        onClear={vi.fn()}
      />
    );
    expect(html).toBe("");
  });

  it("有跨标签页重复选择时提示合并条数", () => {
    const html = renderToStaticMarkup(
      <BulkActionBar
        vodCount={2}
        liveCount={0}
        selectableCount={2}
        allVisibleSelected={false}
        busy={false}
        duplicateCount={1}
        onToggleSelectAll={vi.fn()}
        onDownload={vi.fn()}
        onClear={vi.fn()}
      />
    );
    expect(html).toContain("已合并 ");
    expect(html).toContain("条重复");
    expect(html).toContain('data-bulk-merged');
  });
});

describe("批量结果汇总", () => {
  it("三分展示新建 / 已存在（复用）/ 失败，并提示合并条数", () => {
    const html = renderToStaticMarkup(
      <BulkResultSummary
        outcome={outcome({ merged: 2 })}
        busy={false}
        onRetry={vi.fn()}
        onDismiss={vi.fn()}
      />
    );
    expect(html).toContain("批量结果：新建 ");
    expect(html).toContain("已存在（复用）");
    expect(html).toContain("失败 ");
    expect(html).toContain("提交前已合并 ");
    expect(html).toContain("2");
  });

  it("默认折叠失败详情，展开后显示原因与重试", () => {
    const collapsed = renderToStaticMarkup(
      <BulkResultSummary outcome={outcome()} busy={false} onRetry={vi.fn()} onDismiss={vi.fn()} />
    );
    expect(collapsed).toContain("失败 ");
    expect(collapsed).toContain("展开失败详情");
    expect(collapsed).not.toContain("需会员");

    const expanded = renderToStaticMarkup(
      <BulkResultSummary
        outcome={outcome()}
        busy={false}
        onRetry={vi.fn()}
        onDismiss={vi.fn()}
        defaultExpanded
      />
    );
    expect(expanded).toContain("需会员");
    expect(expanded).toContain("该功能需要会员");
    expect(expanded).toContain("重试");
    expect(expanded).toContain("直播");
  });

  it("全部成功时不显示失败详情入口", () => {
    const html = renderToStaticMarkup(
      <BulkResultSummary
        outcome={outcome({ failed: [] })}
        busy={false}
        onRetry={vi.fn()}
        onDismiss={vi.fn()}
      />
    );
    expect(html).toContain("批量结果：新建 ");
    expect(html).not.toContain("展开失败详情");
  });
});
