#!/usr/bin/env node
/**
 * Loomy 会话引导脚本：把浏览器里已登录的 loomy.xunfei.cn 会话抓下来，
 * 换成本地代理能用的 Core 网关凭证，写进 ~/.config/workbuddy-api/loomy-session.json。
 *
 * 为什么需要这一步（而不是直接复制一个 token）：
 *
 *   网页端 / 桌面端的鉴权是 HttpOnly cookie `loomy_web_session`，
 *   JS 里 `document.cookie` 读不到，而这正是我们需要的那个值。
 *   模型网关（loomyad.xunfei.cn/api/v1）又不认 cookie，只认 32 位 hex 的
 *   Core session —— 官方桌面端自己也是用
 *   `POST /api/workspace/auth/model-session` 拿 cookie 去换的。
 *
 *   所以本脚本用 OpenCLI 的浏览器桥（Chrome 扩展的 cookies API）把 cookie
 *   读出来，再复刻那次交换。之后代理会自动续期，你不需要再跑。
 *
 * 用法：
 *   node scripts/loomy-session.js                 # 抓 cookie + 换凭证 + 落盘 + 校验
 *   node scripts/loomy-session.js --status        # 只读检查（不联网、不写文件）
 *   node scripts/loomy-session.js --no-browser    # 不抓 cookie，用已保存/环境变量的
 *   node scripts/loomy-session.js --cookie 'loomy_web_session=…'   # 手工给 cookie
 *   node scripts/loomy-session.js --json          # 机器可读输出
 *
 * 依赖：OpenCLI 守护进程（`opencli daemon status` 有输出即可）+ Chrome 里已登录
 * loomy.xunfei.cn。没有 OpenCLI 时用 --cookie / LOOMY_WEB_COOKIE 手工喂。
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  describeCredential,
  maskSession,
  mintCredential,
  readCookie,
  readStore,
  storePath,
  workspaceBaseUrl,
  writeStore,
} from "../src/lib/loomy-session.js";

const DAEMON = process.env.OPENCLI_DAEMON_URL || "http://127.0.0.1:19825";
const SITE = "https://loomy.xunfei.cn/";

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name) => {
  const hit = argv.find((a) => a.startsWith(`${name}=`));
  if (hit) return hit.slice(name.length + 1);
  const idx = argv.indexOf(name);
  return idx >= 0 ? argv[idx + 1] : undefined;
};

const JSON_OUT = flag("--json");
const say = (...args) => {
  if (!JSON_OUT) console.log(...args);
};

/**
 * Ask the OpenCLI daemon for the cookies of one origin.
 *
 * This is the same `/command` POST its own CLI sends for the internal `cookies`
 * action (Chrome extension `chrome.cookies.getAll`), which is the only way to
 * see an HttpOnly cookie. No opencli package import, so it keeps working when
 * opencli is upgraded or installed elsewhere.
 */
async function pullCookieFromBrowser() {
  const id = `cmd_loomy_${Date.now()}`;
  let res;
  try {
    res = await fetch(`${DAEMON}/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenCLI": "1" },
      body: JSON.stringify({
        id,
        action: "cookies",
        session: "wb-loomy-session",
        surface: "browser",
        url: SITE,
        timeout: 30,
        deadlineAt: Date.now() + 30_000,
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(
      `连不上 OpenCLI 守护进程（${DAEMON}）：${err.message}\n` +
        "  先确认 `opencli daemon status`，或用 --cookie / LOOMY_WEB_COOKIE 手工喂 cookie",
    );
  }

  const payload = await res.json().catch(() => null);
  if (!payload?.ok) {
    throw new Error(
      `OpenCLI 未返回 cookie：${payload?.error || `HTTP ${res.status}`}\n` +
        "  确认 Chrome 已连上 OpenCLI 扩展，并在浏览器里登录过 loomy.xunfei.cn",
    );
  }
  const cookies = Array.isArray(payload.data) ? payload.data : [];
  const session = cookies.find((c) => c.name === "loomy_web_session");
  if (!session?.value) {
    throw new Error(
      "浏览器里没有 loomy_web_session cookie —— 请先在 Chrome 打开 https://loomy.xunfei.cn/web 并登录",
    );
  }

  // Only the cookies that belong to the workspace host are forwarded; the
  // session alone is enough to mint, and a smaller cookie line is a smaller
  // secret to leak.
  const jar = cookies
    .filter((c) => c.name === "loomy_web_session" || c.name === "appid")
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
  return {
    cookie: jar,
    expiresAt: session.expirationDate ? session.expirationDate * 1000 : null,
  };
}

function printStatus(credential, note) {
  const now = Date.now();
  const expiresIn = credential?.expiresAt
    ? Math.round((credential.expiresAt - now) / 3600_000)
    : null;
  say("");
  say("  Loomy 会话状态");
  say(`   workspace : ${workspaceBaseUrl()}`);
  say(`   gateway   : ${credential?.baseUrl || "—"}`);
  say(`   userId    : ${credential?.userId || readStore()?.userId || "—"}`);
  say(`   cookie    : ${readCookie()?.source || "none"}${note ? ` (${note})` : ""}`);
  say(`   session   : ${credential ? maskSession(credential.session) : "—"}`);
  say(
    `   expires   : ${
      credential?.expiresAt
        ? `${new Date(credential.expiresAt).toISOString()} (${expiresIn}h)`
        : "—"
    }`,
  );
  say(`   store     : ${storePath}`);
  say("");
}

async function main() {
  if (flag("--status")) {
    const status = describeCredential();
    const store = readStore();
    if (JSON_OUT) return console.log(JSON.stringify({ ok: true, status }, null, 2));
    if (!status.configured) {
      console.log(`\n  Loomy 未配置：没有 cookie（${storePath}）`);
      console.log("  运行 `node scripts/loomy-session.js` 抓取浏览器会话\n");
      return process.exitCode = 1;
    }
    return printStatus(
      store?.coreSession
        ? {
            session: store.coreSession,
            expiresAt: Number(store.coreExpiresAt) || null,
            baseUrl: store.modelBaseUrl,
            userId: store.userId,
          }
        : null,
      "cached",
    );
  }

  let note = null;
  const manualCookie = value("--cookie");
  if (manualCookie) {
    // --cookie accepts either a full cookie string or a bare session value.
    const cookie = manualCookie.includes("=")
      ? manualCookie
      : `loomy_web_session=${manualCookie}`;
    writeStore({ webCookie: cookie, coreSession: null, coreExpiresAt: null });
    note = "manual";
  } else if (!flag("--no-browser")) {
    try {
      const pulled = await pullCookieFromBrowser();
      writeStore({
        webCookie: pulled.cookie,
        cookieExpiresAt: pulled.expiresAt,
        coreSession: null,
        coreExpiresAt: null,
      });
      note = "browser";
    } catch (err) {
      const existing = readCookie();
      if (!existing) throw err;
      console.error(`  ⚠ 抓 cookie 失败，改用已保存的会话：${err.message}`);
      note = `cached ${existing.source}`;
    }
  }

  // One full round trip so a broken cookie fails here instead of at request time.
  const credential = await mintCredential({ cookie: readCookie().cookie });
  writeStore({
    webCookie: readCookie().cookie,
    coreSession: credential.session,
    coreExpiresAt: credential.expiresAt,
    userId: credential.userId,
    modelBaseUrl: credential.baseUrl,
  });

  // Prove the gateway accepts it: GET /models with the token header.
  let modelCount = null;
  try {
    const res = await fetch(`${credential.baseUrl}/models`, {
      headers: { token: credential.session, Accept: "application/json" },
      signal: AbortSignal.timeout(20_000),
    });
    const payload = await res.json();
    if (res.ok && Array.isArray(payload?.data)) modelCount = payload.data.length;
    else throw new Error(`HTTP ${res.status} ${payload?.code || ""}`.trim());
  } catch (err) {
    console.error(`  ✗ 网关校验失败：${err.message}`);
    process.exitCode = 1;
  }

  if (JSON_OUT) {
    return console.log(
      JSON.stringify(
        {
          ok: process.exitCode !== 1,
          source: note,
          store: storePath,
          gateway: credential.baseUrl,
          userId: credential.userId,
          session: maskSession(credential.session),
          expiresAt: new Date(credential.expiresAt).toISOString(),
          modelCount,
        },
        null,
        2,
      ),
    );
  }

  printStatus(credential, note);
  say(
    modelCount == null
      ? "  ✗ 网关未通过校验"
      : `  ✓ 可用：网关返回 ${modelCount} 个模型。重启代理（bin/wb restart）后即可使用 loomy/* 模型`,
  );
  say("");
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  main().catch((err) => {
    if (JSON_OUT) {
      console.log(JSON.stringify({ ok: false, error: err.message }, null, 2));
    } else {
      console.error(`\n  ✗ ${err.message}\n`);
    }
    process.exitCode = 1;
  });
}

export { pullCookieFromBrowser };
