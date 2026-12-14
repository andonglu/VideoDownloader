import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { NamingSettings } from "./NamingSettings";

const PAGE_URL = "https://www.youtube.com/watch?v=abc";
const MEDIA_URLES = ["https://rr1---sn-xx.googlevideo.com/videoplayback?itag=137"];

function render(patch: Partial<Parameters<typeof NamingSettings>[0]> = {}): string {
  return renderToStaticMarkup(
    <NamingSettings
      pageUrl={PAGE_URL}
      pageTitle="示例视频"
      mediaUrls={MEDIA_URLES}
      initialExpanded
      {...patch}
    />
  );
}

describe("命名与保存位置设置块", () => {
  it("说明两轮匹配口径并渲染规则列表", () => {
    const html = render({
      initialRules: [
        { hostname: "youtube.com", source: "page-title", folder: "Movies/StreamSnag" },
      ],
    });

    expect(html).toContain("命名与保存位置");
    expect(html).toContain("按播放页域名匹配，媒体在 CDN 域名时同样生效；页面域名未命中才回退媒体域名");
    expect(html).toContain("youtube.com");
    expect(html).toContain("页面标题");
    expect(html).toContain("Movies/StreamSnag");
    expect(html).toContain("使用当前页面域名");
  });

  it("预览按播放页域名命中规则并区分建议名与手动名", () => {
    const html = render({
      initialRules: [
        { hostname: "googlevideo.com", source: "url" },
        { hostname: "youtube.com", source: "page-title" },
      ],
      initialFolder: "VideoDownloader",
    });

    expect(html).toContain("播放页域名 youtube.com 命中");
    expect(html).toContain("建议名（未手改）");
    expect(html).toContain("VideoDownloader/示例视频.mp4");
    expect(html).toContain("手动名（已手改）");
    expect(html).toContain("仅目录生效，文件名保持不变");
    expect(html).toContain("rr1---sn-xx.googlevideo.com");
  });

  it("只配 CDN 域名时提示回退规则", () => {
    const html = render({
      initialRules: [{ hostname: "googlevideo.com", source: "url" }],
    });

    expect(html).toContain("播放页域名未命中，回退媒体域名 googlevideo.com");
  });

  it("未添加规则时显示空提示", () => {
    const html = render({ initialRules: [] });
    expect(html).toContain("尚未添加规则");
    expect(html).toContain("尚未添加规则，使用默认命名");
    expect(html).toContain("VideoDownloader/示例视频.mp4");
  });

  it("模板产出为空时提示回落默认名", () => {
    const html = render({
      initialRules: [{ hostname: "youtube.com", source: "template", template: "{quality}" }],
    });

    expect(html).toContain("已回落到默认名 video");
    expect(html).toContain("VideoDownloader/video.mp4");
  });

  it("下载目录提供输入与恢复默认", () => {
    const html = render({ initialFolder: "Movies" });
    expect(html).toContain("下载目录（相对浏览器下载目录）");
    expect(html).toContain('value="Movies"');
    expect(html).toContain("保存目录");
    expect(html).toContain("恢复默认");
  });
});
