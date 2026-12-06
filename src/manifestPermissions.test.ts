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

function permissionsOf(file: string): string[] {
  const json = JSON.parse(readFileSync(file, "utf8")) as {
    permissions?: string[];
  };
  return json.permissions ?? [];
}

describe("扩展 permissions", () => {
  it("源 manifest.json 包含 storage 等必要权限", () => {
    const perms = permissionsOf(resolve("manifest.json"));
    for (const permission of REQUIRED_PERMISSIONS) {
      expect(perms).toContain(permission);
    }
  });
});
