import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("./check-dist-manifest.mjs", import.meta.url));
const version = "0.3.0";
const permissions = ["activeTab", "downloads", "tabs", "offscreen", "storage", "webNavigation", "declarativeNetRequest"];

function fixture() {
  return {
    package: { version },
    source: { version },
    lock: { version, packages: { "": { version } } },
    dist: {
      version, permissions, optional_permissions: ["webRequest"],
      content_scripts: [{ all_frames: true, matches: ["http://*/*", "https://*/*"] }],
    },
  };
}

let cwd;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "check-dist-manifest-"));
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

function run({ package: pkg, source, lock, dist } = fixture()) {
  mkdirSync(join(cwd, "dist"));
  for (const [file, data] of Object.entries({
    "package.json": pkg,
    "manifest.json": source,
    "package-lock.json": lock,
    "dist/manifest.json": dist,
  })) {
    if (data !== undefined) writeFileSync(join(cwd, file), JSON.stringify(data));
  }
  const result = spawnSync(process.execPath, [script], { cwd, encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
}

const versionFields = [
  ["package.json", (data) => data.package],
  ["manifest.json", (data) => data.source],
  ["package-lock.json", (data) => data.lock],
  ['package-lock.json#packages[""]', (data) => data.lock.packages[""]],
  ["dist/manifest.json", (data) => data.dist],
];

describe("check-dist-manifest CLI", () => {
  it("五处版本一致且权限齐全时通过", () => {
    const result = run();
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain(`version ok: ${version}; permissions ok:`);
  });

  it.each(versionFields.slice(1))("%s 版本不一致时指出实际值和期望值", (file, select) => {
    const data = fixture();
    select(data).version = "0.3.1";
    const result = run(data);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`版本不一致： ${file}=0.3.1`);
    expect(result.stderr).toContain(`期望 ${version}`);
  });

  it.each(versionFields)("%s 缺少版本字段时指出具体位置", (file, select) => {
    const data = fixture();
    delete select(data).version;
    const result = run(data);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`版本字段缺失或无效： ${file} ；`);
  });

  it.each(["", "   ", null, 123])("拒绝无效的基准版本 %j", (invalid) => {
    const data = fixture();
    data.package.version = invalid;
    const result = run(data);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("版本字段缺失或无效： package.json");
    expect(result.stderr).toContain("version 必须为非空字符串");
  });

  it("构建清单不存在时提示先构建", () => {
    const result = run({ ...fixture(), dist: undefined });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("缺少 dist/manifest.json，请先运行 npm run build");
  });

  it("版本一致但缺少必要权限时仍然失败", () => {
    const data = fixture();
    data.dist.permissions = permissions.filter((permission) => permission !== "storage");
    const result = run(data);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("dist/manifest.json 缺少权限： storage");
  });

  it("缺少 declarativeNetRequest 时失败", () => {
    const data = fixture();
    data.dist.permissions = permissions.filter((permission) => permission !== "declarativeNetRequest");
    const result = run(data);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("dist/manifest.json 缺少权限： declarativeNetRequest");
  });

  it.each([
    ["permissions", "declarativeNetRequestWithHostAccess"],
    ["optional_permissions", "declarativeNetRequestFeedback"],
    ["optional_permissions", "declarativeNetRequest"],
  ])("拒绝 %s 中的 %s", (field, permission) => {
    const data = fixture();
    data.dist[field] = [...data.dist[field], permission];
    const result = run(data);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("dist/manifest.json 仅允许在 permissions 中声明 declarativeNetRequest");
  });
});
