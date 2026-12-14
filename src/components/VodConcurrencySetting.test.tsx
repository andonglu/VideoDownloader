import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { VodConcurrencySetting } from "./VodConcurrencySetting";

function render(tier: "free" | "member" | "premium", stored?: number): string {
  return renderToStaticMarkup(
    <VodConcurrencySetting
      tier={tier}
      stored={stored}
      onChange={vi.fn()}
      onReset={vi.fn()}
    />
  );
}

describe("并发设置项", () => {
  it("未设置时按档位上限显示并标注默认，不出现恢复默认", () => {
    const free = render("free");
    expect(free).toContain('<option value="1" selected="">1</option>');
    expect(free).toContain("默认（随档位）");
    expect(free).not.toContain("恢复默认");

    const member = render("member");
    expect(member).toContain('<option value="2" selected="">2</option>');

    const premium = render("premium");
    expect(premium).toContain('<option value="3" selected="">3</option>');
    expect(premium).toContain("默认（随档位）");
  });

  it("显式设置后提供恢复默认；超上限只夹紧展示并提示", () => {
    const premium = render("premium", 3);
    expect(premium).toContain('<option value="3" selected="">3</option>');
    expect(premium).toContain("恢复默认");
    expect(premium).not.toContain("默认（随档位）");

    const downgraded = render("free", 3);
    expect(downgraded).toContain('<option value="1" selected="">1</option>');
    expect(downgraded).toContain("恢复默认");
    expect(downgraded).toContain("已按 ");
    expect(downgraded).toContain("生效；存储保留你的选择");
  });
});
