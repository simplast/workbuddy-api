/**
 * Loomy 凭证管理（两层鉴权）。
 *
 * Loomy（讯飞）有两条互不相通的鉴权通道，必须分清：
 *
 *   1. 网页 / 桌面端站点   https://loomy.xunfei.cn
 *      认 cookie `loomy_web_session`（HttpOnly，约 14 天）。
 *      网页端 /web/api/* 与桌面端的 /api/workspace/* 都靠它。
 *
 *   2. 模型网关（Core）    https://loomyad.xunfei.cn/api/v1
 *      认 32 位 hex 的 Core session：`token:` 头走 GET /models，
 *      `Authorization: Bearer` 走 POST /chat/completions（两个头都带最省事）。
 *      这是原生 OpenAI 协议 —— messages / tools / reasoning_effort / stream 全支持。
 *
 * 两者之间的桥是官方桌面端自己在用的那次交换（见安装包
 * Contents/Resources/loomy-release.json 的 modelBaseUrl，与
 * app/electron/auth-handlers.js 里 `client.request('model-session')`）：
 *
 *   POST {workspace}/api/workspace/auth/model-session   （带网页 cookie）
 *     → { session, baseUrl, expiresAt, userId }
 *
 * 这里复刻同一条链路，于是只要本机 Chrome/桌面端还登着 loomy.xunfei.cn，
 * 就不需要手工复制任何 token：
 *
 *   scripts/loomy-session.js  把 cookie 抓进 ~/.config/workbuddy-api/loomy-session.json
 *     → 本模块自动换取 Core session，并在过期前 1 小时静默续期。
 *
 * 存储文件（chmod 600，别提交、别外传）：
 *   LOOMY_SESSION_FILE  默认 ${XDG_CONFIG_HOME:-~/.config}/workbuddy-api/loomy-session.json
 *   {
 *     "version": 1,
 *     "webCookie": "loomy_web_session=…",      // 上游 cookie（脚本写入）
 *     "coreSession": "<32hex>",               // 换出来的网关凭证（本模块写回缓存）
 *     "coreExpiresAt": 1798093709927,
 *     "userId": "…"
 *   }
 *
 * 也可以完全不用文件，直接给环境变量（适合服务器/容器）：
 *   LOOMY_WEB_COOKIE="loomy_web_session=…"   完整 cookie 串
 *   LOOMY_WEB_SESSION="<32hex 或 cookie 值>"  只给会话值
 */
import fs from "node:fs";
import path from "node:path";

const HOME = process.env.HOME || process.env.USERPROFILE || "";
// Our own config dir — deliberately not ~/.workbuddy, which belongs to the
// CodeBuddy/WorkBuddy desktop app this proxy also reads model config from.
const CONFIG_HOME = process.env.XDG_CONFIG_HOME || path.join(HOME, ".config");
const DEFAULT_STORE = path.join(CONFIG_HOME, "workbuddy-api", "loomy-session.json");


/** Where the store file lives. */
export const storePath = process.env.LOOMY_SESSION_FILE || DEFAULT_STORE;

/** Renew this long before the Core session actually expires. */
const REFRESH_MARGIN_MS = Number(process.env.LOOMY_REFRESH_MARGIN_MS || 3_600_000);
const MINT_TIMEOUT_MS = Number(process.env.LOOMY_MINT_TIMEOUT_MS || 20_000);

/** Website origin that mints Core sessions (same value the desktop app ships). */
export function workspaceBaseUrl() {
  return (process.env.LOOMY_WORKSPACE_BASE_URL || "https://loomy.xunfei.cn").replace(/\/+$/, "");
}

/** Default model gateway; the mint response may override it. */
export function configuredModelBaseUrl() {
  return (process.env.LOOMY_MODEL_BASE_URL || "https://loomyad.xunfei.cn/api/v1").replace(/\/+$/, "");
}

export const maskSession = (value) => {
  const v = String(value || "");
  if (!v) return "";
  if (v.length <= 12) return `${v.slice(0, 2)}…`;
  return `${v.slice(0, 6)}…${v.slice(-4)}`;
};

// ─── store I/O ──────────────────────────────────────────────────────────
let _cache = { path: null, mtimeMs: 0, data: null };

/** Read the store file, reusing the last parse while mtime is unchanged. */
export function readStore() {
  try {
    const stat = fs.statSync(storePath);
    if (_cache.path === storePath && _cache.mtimeMs === stat.mtimeMs) return _cache.data;
    const data = JSON.parse(fs.readFileSync(storePath, "utf8"));
    _cache = { path: storePath, mtimeMs: stat.mtimeMs, data };
    return data;
  } catch {
    _cache = { path: storePath, mtimeMs: 0, data: null };
    return null;
  }
}

/**
 * Merge fields into the store file (0600). When the file does not exist it is
 * created only if `create` is set — a deployment that feeds the cookie through
 * env vars should not leave a stray file behind.
 */
export function writeStore(patch, { create = true } = {}) {
  const existing = readStore();
  if (!existing && !create) return null;

  const next = {
    version: 1,
    ...(existing || {}),
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  const dir = path.dirname(storePath);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${storePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, storePath);
    fs.chmodSync(storePath, 0o600);
  } catch (err) {
    console.error(`[loomy] 写入 ${storePath} 失败: ${err.message}`);
    return null;
  }
  _cache = { path: null, mtimeMs: 0, data: null };
  return next;
}

/** Full cookie string for loomy.xunfei.cn, from env or the store. */
export function readCookie() {
  const envCookie = String(process.env.LOOMY_WEB_COOKIE || "").trim();
  if (envCookie) return { cookie: envCookie, source: "env" };

  const envSession = String(process.env.LOOMY_WEB_SESSION || "").trim();
  if (envSession) return { cookie: `loomy_web_session=${envSession}`, source: "env" };

  const store = readStore();
  const stored = String(store?.webCookie || store?.webSession || "").trim();
  if (stored) return { cookie: stored, source: "file" };

  return null;
}

export function isConfigured() {
  return Boolean(readCookie());
}

// ─── Core session minting ───────────────────────────────────────────────
/** @type {{cookie: string, session: string, baseUrl: string, expiresAt: number, userId: string}|null} */
let _credential = null;
let _inflight = null;
let _lastError = null;

/**
 * Exchange a website cookie for a Core (gateway) session.
 *
 * @param {{cookie: string, signal?: AbortSignal}} opts
 */
export async function mintCredential({ cookie, signal } = {}) {
  if (!cookie) throw new Error("Loomy 未配置：缺少网页会话 cookie");
  const workspace = workspaceBaseUrl();
  const url = `${workspace}/api/workspace/auth/model-session`;

  // Node 18 has no AbortSignal.any — own timeout controller instead.
  const ac = new AbortController();
  const timer = setTimeout(
    () => ac.abort(new Error(`mint timeout ${MINT_TIMEOUT_MS}ms`)),
    MINT_TIMEOUT_MS,
  );
  const onAbort = () => ac.abort(signal.reason);
  signal?.addEventListener("abort", onAbort, { once: true });

  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Cookie: cookie,
        // The workspace endpoint has a CSRF guard: a foreign Origin is refused
        // with INVALID_ORIGIN, no Origin at all is treated as a non-browser call.
        Origin: workspace,
        Referer: `${workspace}/`,
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
          "(KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36",
      },
      body: "{}",
      signal: ac.signal,
    });
  } catch (err) {
    const e = new Error(`Loomy 换取网关凭证失败（网络）: ${err.message}`);
    e.code = "LOOMY_MINT_NETWORK";
    throw e;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }

  const payload = await res.json().catch(() => null);
  const data = payload?.data;
  if (!res.ok || !payload?.success || !data?.session) {
    const code = payload?.code || `HTTP_${res.status}`;
    const hint =
      res.status === 401 || code === "UNAUTHENTICATED"
        ? "网页会话已失效，请在浏览器重新登录 loomy.xunfei.cn 后执行 `node scripts/loomy-session.js`"
        : "请检查网络，或重新执行 `node scripts/loomy-session.js`";
    const err = new Error(`Loomy 换取网关凭证失败（${code}）：${hint}`);
    err.code = "LOOMY_MINT_FAILED";
    err.status = res.status;
    throw err;
  }

  const expiresAt = Number(data.expiresAt);
  return {
    cookie,
    session: String(data.session),
    baseUrl: String(data.baseUrl || configuredModelBaseUrl()).replace(/\/+$/, ""),
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + 6 * 3600_000,
    userId: String(data.userId || ""),
  };
}

/**
 * Current Core credential, minting/refreshing as needed.
 *
 * Cached by the cookie it was minted from: re-running the helper script (which
 * rewrites the cookie) rotates the credential on the next request without a
 * proxy restart.
 */
export async function getCredential({ force = false, signal } = {}) {
  const source = readCookie();
  if (!source) {
    throw new Error(
      "Loomy 未配置：请先执行 `node scripts/loomy-session.js` 抓取网页会话，" +
        "或设置 LOOMY_WEB_COOKIE / LOOMY_WEB_SESSION",
    );
  }

  const fresh = _credential && _credential.cookie === source.cookie;
  if (!force && fresh && _credential.expiresAt - Date.now() > REFRESH_MARGIN_MS) {
    return _credential;
  }

  // One mint at a time — a burst of requests must not fire N exchanges.
  if (!_inflight) {
    _inflight = (async () => {
      const now = Date.now();
      const store = readStore();
      const cached = store?.coreSession;
      const cachedExp = Number(store?.coreExpiresAt || 0);
      // The file may already hold a still-valid credential (written on a
      // previous boot, or by the CLI) — reuse it before spending a round trip.
      if (!force && cached && cachedExp - now > REFRESH_MARGIN_MS && store?.webCookie === source.cookie) {
        return { ...storeCredentialShape(cached, store), cookie: source.cookie };
      }

      const credential = await mintCredential({ cookie: source.cookie, signal });
      if (source.source === "file") {
        // Cache the minted token next to the cookie so a restart starts warm.
        writeStore(
          {
            coreSession: credential.session,
            coreExpiresAt: credential.expiresAt,
            userId: credential.userId,
            modelBaseUrl: credential.baseUrl,
          },
          { create: false },
        );
      }
      return credential;
    })()
      .then((cred) => {
        _credential = cred;
        _lastError = null;
        return cred;
      })
      .catch((err) => {
        _lastError = err;
        throw err;
      })
      .finally(() => {
        _inflight = null;
      });
  }
  return _inflight;
}

function storeCredentialShape(session, store) {
  return {
    session,
    baseUrl: String(store.modelBaseUrl || configuredModelBaseUrl()).replace(/\/+$/, ""),
    expiresAt: Number(store.coreExpiresAt),
    userId: String(store.userId || ""),
  };
}

/** Drop the cached credential after an upstream 401 so the next request re-mints. */
export function invalidateCredential(session) {
  if (!_credential) return;
  if (session && _credential.session !== session) return;
  _credential = null;
}

/** Masked status for /health — never prints the cookie or the session. */
export function describeCredential() {
  const source = readCookie();
  if (!source) {
    return { configured: false, store: storePath, hint: "node scripts/loomy-session.js" };
  }
  const cred = _credential;
  return {
    configured: true,
    cookieSource: source.source,
    store: source.source === "file" ? storePath : null,
    workspaceBaseUrl: workspaceBaseUrl(),
    modelBaseUrl: cred?.baseUrl || configuredModelBaseUrl(),
    userId: cred?.userId || readStore()?.userId || null,
    coreSession: cred ? maskSession(cred.session) : null,
    expiresAt: cred ? new Date(cred.expiresAt).toISOString() : null,
    error: _lastError ? _lastError.message : null,
  };
}

/** Test seam: forget everything cached in this process. */
export function _resetForTests() {
  _credential = null;
  _inflight = null;
  _lastError = null;
  _cache = { path: null, mtimeMs: 0, data: null };
}
