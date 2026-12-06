import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const REQUIRED_PERMISSIONS = [
  "activeTab",
  "downloads",
  "tabs",
  "offscreen",
  "storage",
  "webNavigation",
] as const;

const DNR_PERMISSIONS = ["declarativeNetRequest", "declarativeNetRequestWithHostAccess", "declarativeNetRequestFeedback"];

const manifest = JSON.parse(readFileSync(resolve("manifest.json"), "utf8")) as {
  permissions?: string[];
  optional_permissions?: string[];
};

describe("扩展 permissions", () => {
  it("源 manifest.json 包含 storage 等必要权限", () => {
    for (const permission of REQUIRED_PERMISSIONS) {
      expect(manifest.permissions ?? []).toContain(permission);
    }
  });

  it.each(DNR_PERMISSIONS)("源 manifest.json 不声明 %s", (permission) => {
    expect(manifest.permissions ?? []).not.toContain(permission);
    expect(manifest.optional_permissions ?? []).not.toContain(permission);
  });
});
