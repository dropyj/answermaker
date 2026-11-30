// 同步面板纯逻辑自查（项1）：路径拼接（Windows/POSIX 分隔符、尾部分隔符、空目录）、
// 同步包路径与建议文件夹、文件大小格式化。用 esbuild 打包真实的 src/sync.ts 后断言。
// 用法：npm run syncpanel:check
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`✓ ${name}${extra ? ` — ${extra}` : ""}`); }
  else { fail++; console.log(`✗ ${name}${extra ? ` — ${extra}` : ""}`); }
}

const dir = mkdtempSync(join(tmpdir(), "am-sync-panel-check-"));
const bundlePath = join(dir, "sync.mjs");
try {
  await build({
    entryPoints: ["src/sync.ts"],
    bundle: true, format: "esm", platform: "node",
    outfile: bundlePath, logLevel: "silent",
  });
  const { joinSyncPath, syncPackagePath, suggestedSyncFolder, formatBytes, SYNC_FILENAME } =
    await import(pathToFileURL(bundlePath).href);

  // —— 路径拼接 ——
  check("Windows 路径用反斜杠拼接", joinSyncPath("D:\\Cloud\\AnswerMaker", "AnswerMaker-sync.amsync") === "D:\\Cloud\\AnswerMaker\\AnswerMaker-sync.amsync");
  check("Windows 尾部反斜杠先去掉", joinSyncPath("D:\\Cloud\\AnswerMaker\\", "x") === "D:\\Cloud\\AnswerMaker\\x");
  check("POSIX 路径用斜杠拼接", joinSyncPath("/home/u/sync", "x") === "/home/u/sync/x");
  check("POSIX 尾部斜杠先去掉", joinSyncPath("/home/u/sync/", "x") === "/home/u/sync/x");
  check("混合尾部分隔符都去掉", joinSyncPath("/home/u/sync\\/", "x") === "/home/u/sync/x");
  check("空目录只回文件名", joinSyncPath("", "x") === "x");
  check("首尾空白被 trim", joinSyncPath("  /a/b  ", "x") === "/a/b/x");

  // —— 同步包路径 / 建议文件夹 ——
  check("syncPackagePath 拼 SYNC_FILENAME", syncPackagePath("/data/sync") === `/data/sync/${SYNC_FILENAME}`);
  check("syncPackagePath 与 joinSyncPath 一致", syncPackagePath("D:\\Sync") === joinSyncPath("D:\\Sync", SYNC_FILENAME));
  check("建议文件夹在文档目录下", suggestedSyncFolder("C:\\Users\\u\\Documents") === "C:\\Users\\u\\Documents\\AnswerMakerSync");
  check("建议文件夹 POSIX", suggestedSyncFolder("/home/u/Documents") === "/home/u/Documents/AnswerMakerSync");

  // —— 文件大小格式化 ——
  check("0 字节", formatBytes(0) === "0 B");
  check("小于 1KB", formatBytes(512) === "512 B");
  check("整 KB", formatBytes(1024) === "1.0 KB");
  check("小数 KB", formatBytes(1536) === "1.5 KB");
  check("整 MB", formatBytes(1024 * 1024) === "1.00 MB");
  check("小数 MB", formatBytes(5.5 * 1024 * 1024) === "5.50 MB");
  check("整 GB", formatBytes(1024 * 1024 * 1024) === "1.00 GB");
  check("负数回占位", formatBytes(-1) === "—");
  check("NaN 回占位", formatBytes(Number.NaN) === "—");
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${fail === 0 ? "PASS" : "FAIL"} ${pass}/${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
