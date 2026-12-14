/**
 * 运行 Firefox 能力探测扩展，收集 webRequest 阻断结果。
 */
import path from "node:path";
import { Gecko, ROOT, SERVER, createProfile, resetServer, serverState, waitFor, sleep } from "./lib.mjs";
import { mkdir, rm, writeFile } from "node:fs/promises";

const here = path.join(ROOT, "e2e/firefox-poc");
const profile = path.join(here, "artifacts/firefox-profile-capability");
const downloads = path.join(here, "artifacts/firefox-downloads-capability");
const logsDir = path.join(here, "artifacts/logs");

await mkdir(logsDir, { recursive: true });
await rm(profile, { recursive: true, force: true });
await rm(downloads, { recursive: true, force: true });
createProfile(profile, downloads);
await resetServer();

const gecko = new Gecko({ logFile: path.join(logsDir, "geckodriver-capability.log") });
await gecko.start();
const session = await gecko.newSession({ profile });
await session.connectBidi();
await session.installExtension(path.join(here, "webrequest-probe"));
await session.navigate(`${SERVER}/`);

const result = await waitFor(async () => {
  const state = await serverState();
  return state.pocLogs.find((event) => event.event === "webrequest-probe") || null;
}, { timeout: 20_000, interval: 400, label: "webRequest 探测" });

// 页面发起的请求更能代表站点网络请求；扩展自身 fetch 在 Firefox 不经过自己的 webRequest。
const pageProbe = await session.executeAsync(`
  const done = arguments[arguments.length - 1];
  fetch("${SERVER}/should-block?t=" + Date.now(), { cache: "no-store" }).then(
    () => done({ blocked: false }),
    (error) => done({ blocked: /NetworkError|TypeError|abort/i.test(String(error)), error: String(error) })
  );
`);
result.data.pageRequest = pageProbe;
await sleep(3500);
const seen = (await serverState()).pocLogs.find((event) => event.event === "webrequest-seen");
if (seen) result.data.seen = seen.data;

await writeFile(path.join(logsDir, "capability-webrequest.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
await session.close();
await gecko.stop();
await sleep(300);
process.exit(0);
