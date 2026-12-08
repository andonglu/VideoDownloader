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
  "declarativeNetRequest",
] as const;

const DNR_PERMISSIONS = ["declarativeNetRequestWithHostAccess", "declarativeNetRequestFeedback"];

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

  it("declarativeNetRequest 只作为必选权限，不重复出现在可选权限中", () => {
    expect(manifest.permissions ?? []).toContain("declarativeNetRequest");
    expect(manifest.optional_permissions ?? []).not.toContain("declarativeNetRequest");
  });
});
