// 同步面板纯逻辑自查：路径拼接（Windows/POSIX 分隔符、尾部分隔符、空目录）、
// 同步包路径与建议文件夹、文件大小格式化；以及 syncSession 会话口令单例
// （set/get/clear、改口令作废验证）与记住口令（按账号标识存取/不匹配/清除）。
// 用 esbuild 打包真实的 src/sync.ts 与 src/syncSession.ts 后断言。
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

  // —— syncSession：会话口令单例 + 记住口令 ——
  const sessionBundlePath = join(dir, "syncSession.mjs");
  await build({
    entryPoints: ["src/syncSession.ts"],
    bundle: true, format: "esm", platform: "node",
    outfile: sessionBundlePath, logLevel: "silent",
  });
  const ss = await import(pathToFileURL(sessionBundlePath).href);
  const fakeStorage = () => {
    const m = new Map();
    return {
      getItem: (k) => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => { m.set(k, String(v)); },
      removeItem: (k) => { m.delete(k); },
    };
  };

  // 单例 set/get/clear
  ss.clearSyncSession();
  check("单例初始为空且未验证", ss.getSyncSession().passphrase === "" && ss.getSyncSession().verified === false);
  ss.setSyncSessionPassphrase("secret-1");
  check("输入口令后单例保存且未验证", ss.getSyncSession().passphrase === "secret-1" && ss.getSyncSession().verified === false);
  ss.markSyncSessionVerified();
  check("标记后已验证", ss.getSyncSession().verified === true);
  ss.setSyncSessionPassphrase("secret-1");
  check("同值再输入不作废验证", ss.getSyncSession().verified === true);
  ss.setSyncSessionPassphrase("secret-2");
  check("改口令作废已验证", ss.getSyncSession().passphrase === "secret-2" && ss.getSyncSession().verified === false);
  ss.setSyncSession("secret-3", true);
  check("整体设置口令+已验证", ss.getSyncSession().passphrase === "secret-3" && ss.getSyncSession().verified === true);
  ss.clearSyncSession();
  check("清空后回到初始", ss.getSyncSession().passphrase === "" && ss.getSyncSession().verified === false);
  ss.markSyncSessionVerified();
  check("空口令不标记已验证", ss.getSyncSession().verified === false);

  // 订阅通知
  let notified = 0;
  const unsub = ss.subscribeSyncSession(() => { notified++; });
  ss.setSyncSessionPassphrase("abc");
  check("状态变化通知订阅者", notified === 1);
  unsub();
  ss.setSyncSessionPassphrase("abcd");
  check("取消订阅后不再通知", notified === 1);
  ss.clearSyncSession();

  // 账号标识
  check("已登录用邮箱作标识", ss.syncAccountId({ sessionToken: "t", accountEmail: "a@b.c", serverToken: "" }) === "a@b.c");
  check("有会话无邮箱回 legacy", ss.syncAccountId({ sessionToken: "t", accountEmail: "", serverToken: "" }) === "legacy");
  check("只有手动 Token 回 legacy", ss.syncAccountId({ sessionToken: "", accountEmail: "", serverToken: "dt" }) === "legacy");
  check("未登录回 local", ss.syncAccountId({ sessionToken: "", accountEmail: "", serverToken: "" }) === "local");

  // 记住口令：按账号存取
  const st = fakeStorage();
  check("未存时读取为 null", ss.loadRememberedPass("a@b.c", st) === null);
  ss.saveRememberedPass("a@b.c", "pw-123", st);
  check("同账号读回口令", ss.loadRememberedPass("a@b.c", st) === "pw-123");
  check("异账号读不到（不串号）", ss.loadRememberedPass("other@b.c", st) === null);
  check("local 标识读不到邮箱账号的口令", ss.loadRememberedPass("local", st) === null);
  ss.saveRememberedPass("local", "pw-local", st);
  check("覆盖存储后按新账号读回", ss.loadRememberedPass("local", st) === "pw-local");
  ss.clearRememberedPass(st);
  check("清除后读不到", ss.loadRememberedPass("local", st) === null);
  ss.saveRememberedPass("", "pw", st);
  check("空账号不保存", ss.loadRememberedPass("", st) === null);

  // —— 聊天记录纳入同步开关（优化项8） ——
  const syncMod = await import(pathToFileURL(bundlePath).href);
  {
    const store = new Map();
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };
    check("includeChats 默认关", syncMod.loadIncludeChats() === false);
    syncMod.saveIncludeChats(true);
    check("includeChats 开后读回 true 且键名固定",
      syncMod.loadIncludeChats() === true && syncMod.INCLUDE_CHATS_KEY === "am_sync_include_chats");
    syncMod.saveIncludeChats(false);
    check("includeChats 关后读回 false", syncMod.loadIncludeChats() === false);

    const basePayload = {
      version: 1, deviceId: "dev-1", deviceName: "设备-A", exportedAt: 1700000000000,
      vault: null, projects: [], links: [], systems: [], notes: [], todos: [], events: [], accounts: [],
    };
    const chatRec = {
      id: "s1", title: "会话一", createdAt: 100, updatedAt: 200, model: "ollama", mode: "chat",
      messages: [{ role: "user", text: "你好" }, { role: "assistant", text: "你好！" }],
    };
    const offPkg = JSON.parse(await syncMod.buildSyncPackage(basePayload, "pass-123456"));
    check("开关关：包头 counts 不含 chats", !("chats" in (offPkg.counts ?? {})));
    const offPayload = await syncMod.openSyncPackage(JSON.stringify(offPkg), "pass-123456");
    check("开关关：payload 无 chats 字段（旧包形状）", offPayload.chats === undefined);

    const onPayload = await syncMod.openSyncPackage(
      await syncMod.buildSyncPackage({ ...basePayload, chats: [chatRec] }, "pass-123456"), "pass-123456");
    check("开关开：chats 随包往返保真",
      Array.isArray(onPayload.chats) && onPayload.chats.length === 1 &&
      onPayload.chats[0].id === "s1" && onPayload.chats[0].messages.length === 2);
    const onPkg = JSON.parse(await syncMod.buildSyncPackage({ ...basePayload, chats: [chatRec] }, "pass-123456"));
    check("开关开：包头 counts 含 chats=1", onPkg.counts?.chats === 1);

    // 合并语义：同 id 新者胜、不重复追加（mergeById 与 App 合并同一实现）
    const localChats = [chatRec, { ...chatRec, id: "s2", title: "本地独有", updatedAt: 50 }];
    const incomingChats = [
      { ...chatRec, title: "远端较新", updatedAt: 300 },
      { ...chatRec, id: "s3", title: "远端新增", updatedAt: 10 },
    ];
    const merged = syncMod.mergeById(localChats, incomingChats);
    check("聊天合并：去重 + 新者胜 + 本地独有保留",
      merged.merged.length === 3 && merged.added === 1 && merged.updated === 1 &&
      merged.merged.find((c) => c.id === "s1")?.title === "远端较新" &&
      merged.merged.some((c) => c.id === "s2"));
    const older = syncMod.mergeById([{ ...chatRec, title: "本地较新", updatedAt: 500 }], [chatRec]);
    check("聊天合并：远端较旧不覆盖本地", older.updated === 0 && older.merged[0].title === "本地较新");
    delete globalThis.localStorage;
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${fail === 0 ? "PASS" : "FAIL"} ${pass}/${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
