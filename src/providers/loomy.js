/**
 * Loomy (讯飞) provider — the Core model gateway, native OpenAI protocol.
 *
 * Upstream: https://loomyad.xunfei.cn/api/v1 (loomy-release.json `modelBaseUrl`
 * in the official desktop app), so unlike CodeBuddy there is no protocol
 * adaptation: messages, tools, reasoning_effort, images and streaming all pass
 * through as-is. What the gateway does demand is a *request fingerprint* that
 * looks like the official desktop client, plus a 32-hex Core session that is
 * minted from the website cookie (see lib/loomy-session.js).
 *
 * Two auth headers, deliberately both:
 *   token: <core session>               → GET /models
 *   Authorization: Bearer <core session> → POST /chat/completions
 * Sending both keeps one header builder for every endpoint.
 *
 * Identity headers mirror `officialProviderHeaders()` + `desktopClient()` in the
 * desktop app (app/src/adapters/models/): traceparent is regenerated per
 * request, ChatId stays stable for one conversation (the gateway aggregates
 * points per ChatId and `auto` routing keys on it), MsgId/TurnId are per turn.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OpenAIProvider } from "./base.js";
import { deriveConversationId } from "./codebuddy.js";
import {
  getCredential,
  invalidateCredential,
  isConfigured,
  describeCredential,
} from "../lib/loomy-session.js";

const CLIENT_VERSION = process.env.LOOMY_CLIENT_VERSION || "2.0.0";
const CATALOG_TTL_MS = Number(process.env.LOOMY_CATALOG_TTL_MS || 300_000);
const CATALOG_TIMEOUT_MS = Number(process.env.LOOMY_CATALOG_TIMEOUT_MS || 20_000);
// 积分快照缓存：/points/records 是一次真实的后端查询，监控/脚本会反复来问。
const CREDIT_TTL_MS = Number(process.env.LOOMY_CREDIT_TTL_MS || 30_000);
// The gateway is a queue, not a fast endpoint: measured 70–120s to first byte
// while busy (2026-12-10), with no error, no charge, and no rate-limit header.
// 180s gives it room without turning a real outage into a 5-minute hang.
const CONNECT_TIMEOUT_MS = Number(process.env.LOOMY_CONNECT_TIMEOUT_MS || 180_000);
const CREDIT_TIMEOUT_MS = Number(process.env.LOOMY_CREDIT_TIMEOUT_MS || 20_000);
const UA_CHROME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36";

const hex = (len) => crypto.randomBytes(len / 2).toString("hex");

/** The desktop client validates this shape before sending X-Loomy-Device-ID. */
const DEVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$/;

let _deviceId = null;

/**
 * Stable device id. Priority: explicit env → the desktop app's own id file
 * (~/.loomy/device-id) → a hash of host+user, so one machine keeps one id
 * across restarts without us inventing a random value per boot.
 */
export function resolveDeviceId() {
  if (_deviceId) return _deviceId;

  const fromEnv = String(process.env.LOOMY_DEVICE_ID || "").trim();
  if (DEVICE_ID_RE.test(fromEnv)) {
    _deviceId = fromEnv;
    return _deviceId;
  }

  for (const candidate of [path.join(os.homedir(), ".loomy", "device-id")]) {
    try {
      const raw = fs.readFileSync(candidate, "utf8").trim();
      if (DEVICE_ID_RE.test(raw)) {
        _deviceId = raw;
        return _deviceId;
      }
    } catch {
      /* no desktop install — fall through */
    }
  }

  const seed = `${os.hostname()}|${os.homedir()}|${process.env.USER || ""}`;
  _deviceId = `loomy-fp-${crypto.createHash("sha256").update(seed).digest("hex").slice(0, 12)}`;
  return _deviceId;
}

/** Per-request identity headers (traceparent rotates, ChatId is per conversation). */
export function buildIdentityHeaders(body) {
  const chatId = deriveConversationId(body);
  return {
    traceparent: `00-${hex(32)}-${hex(16)}-01`,
    ChatId: chatId,
    MsgId: crypto.randomUUID(),
    TurnId: crypto.randomUUID(),
    "X-Loomy-Device-ID": resolveDeviceId(),
    "X-Loomy-Client": `loomy-desktop/${CLIENT_VERSION}`,
    "loomy-version": CLIENT_VERSION,
    "User-Agent": `${UA_CHROME} Loomy/${CLIENT_VERSION}`,
  };
}

/** Map one gateway model row → the proxy's internal model shape. */
export function normalizeLoomyModel(row) {
  if (!row || typeof row.id !== "string") return null;
  const caps = row.capabilities || {};
  const inputModalities = caps.input_modalities || ["text"];
  const outputModalities = caps.output_modalities || ["text"];
  // Image/video generators speak `openai_chat` too but answer with media — they
  // are not usable as a chat model, so they never reach /v1/models.
  if (!outputModalities.includes("text")) return null;
  if (row.type && row.type !== "chat") return null;
  if (row.protocol && row.protocol !== "openai_chat") return null;

  const efforts = Array.isArray(row.reasoning_efforts) ? row.reasoning_efforts : null;
  return {
    id: row.id,
    name: row.name || row.id,
    description: row.description || "",
    maxInputTokens: Number(row.context_length) || 128_000,
    maxOutputTokens: Number(row.max_output_tokens) || 16_384,
    supportsImages: inputModalities.includes("image"),
    supportsToolCall: caps.function_calling !== false,
    supportsReasoning: Boolean(caps.reasoning),
    supportedEfforts: efforts,
    // `none` is the gateway's real "off" value — see offEffort below.
    defaultEffort: row.default_reasoning_effort || null,
    canDisableThinking: Boolean(efforts?.includes("none")),
    offEffort: "none",
  };
}

/**
 * Turn `/points/records` into a compact snapshot.
 *
 * `dailyCycleDate` is the gateway's own UTC+8 cycle date, so "today" is derived
 * from the server's clock rather than ours. `complete` says whether the page
 * covered the whole day: a short page, or one entry that already belongs to an
 * earlier cycle, proves we saw the day's first debit.
 *
 * @param {{balance?:number, dailyBalance?:number, availableBalance?:number, list?:object[], total?:number}|null} data
 * @param {{size?:number, activation?:{activated?:boolean}|null, now?:number}} [opts]
 */
export function summarizeCredit(data, { size = 20, activation = null, now = Date.now() } = {}) {
  const list = Array.isArray(data?.list) ? data.list : [];
  const todayCst = new Date(now + 8 * 3600_000).toISOString().slice(0, 10);

  let todayPoints = 0;
  let todayRecords = 0;
  for (const row of list) {
    if (row?.dailyCycleDate !== todayCst) continue;
    if (row.direction !== "debit") continue;
    const points = Number(row.pointsActual);
    if (Number.isFinite(points)) todayPoints += points;
    todayRecords++;
  }

  const oldest = list[list.length - 1];
  const complete = list.length < size || (oldest && oldest.dailyCycleDate !== todayCst);

  return {
    provider: "loomy",
    unit: "points",
    balance: data?.balance ?? null,
    dailyBalance: data?.dailyBalance ?? null,
    availableBalance: data?.availableBalance ?? null,
    today: {
      date: todayCst,
      points: Number(todayPoints.toFixed(2)),
      records: todayRecords,
      // false = 今天流水超过一页，today.points 只是本页的合计
      complete: Boolean(complete),
    },
    ledger: list.slice(0, size).map((row) => ({
      at: Number.isFinite(Number(row.createdAt))
        ? new Date(Number(row.createdAt) * 1000).toISOString()
        : null,
      model: row.modelName ?? null,
      points: row.pointsActual ?? null,
      direction: row.direction ?? null,
      source: row.consumeSource ?? null,
      description: row.description ?? null,
      balanceAfter: row.balanceAfter ?? null,
    })),
    totalRecords: data?.total ?? null,
    ...(activation && typeof activation.activated === "boolean"
      ? { activated: activation.activated }
      : {}),
  };
}

export class LoomyProvider extends OpenAIProvider {
  constructor(opts) {
    super({ ...opts, label: opts.label || "loomy" });
    /** @type {{at: number, models: object[]}|null} */
    this._catalog = null;
    this._catalogInflight = null;
    this._catalogError = null;
    /** @type {string|null} */
    this._lastSession = null;
    /** @type {{at: number, value: object}|null} */
    this._credit = null;
  }

  static isConfigured() {
    return isConfigured();
  }

  // ─── upstream request ───────────────────────────────────────────────
  /** Loomy queues; give header-arrival a much wider budget than CodeBuddy. */
  connectTimeoutMs() {
    return CONNECT_TIMEOUT_MS;
  }

  /** baseURL already ends with /api/v1 — the gateway has no extra prefix. */
  resolveURL() {
    return `${this.baseURL}/chat/completions`;
  }

  /**
   * Async on purpose: the Core session is short-lived and may need minting.
   * fetchUpstream awaits this hook (await works for the sync base class too).
   */
  async buildHeaders(body = null) {
    const cred = await getCredential();
    this._lastSession = cred.session;
    return {
      "Content-Type": "application/json",
      Accept: "application/json",
      token: cred.session,
      Authorization: `Bearer ${cred.session}`,
      ...buildIdentityHeaders(body),
    };
  }

  /** A 401 means the minted session died early — drop it so the next call re-mints. */
  postResponse(response) {
    if (response?.status === 401) invalidateCredential(this._lastSession);
  }

  /** Conversation id used for identity + cache diagnostics. */
  getConversationId(body) {
    return deriveConversationId(body);
  }

  /** Case-insensitive alias → canonical upstream id (`glm-5.3-flash` → `GLM-5.3-Flash`). */
  resolveModel(alias) {
    const raw = String(alias || "").replace(/^loomy[/:]/i, "");
    const hit = this._catalog?.models?.find(
      (m) => m.id.toLowerCase() === raw.toLowerCase(),
    );
    return hit ? hit.id : raw;
  }

  /**
   * Does this provider serve `model`?
   *
   * `claimsModelExact` is tier 2 in the registry (the id is spelled exactly as
   * the gateway lists it); `claimsModel` is the loose tier below it.
   */
  claimsModelExact(model) {
    const raw = String(model || "");
    if (/^loomy[/:]/i.test(raw)) return true;
    return Boolean(this._catalog?.models?.some((m) => m.id === raw));
  }

  claimsModel(model) {
    const raw = String(model || "");
    if (/^loomy[/:]/i.test(raw)) return true;
    const catalog = this._catalog?.models;
    if (!catalog) return false;
    const lower = raw.toLowerCase();
    return catalog.some((m) => m.id.toLowerCase() === lower);
  }

  // ─── model catalog ──────────────────────────────────────────────────
  /** Fetch the gateway model list (5 min cache). Returns [] on failure. */
  async listModels({ force = false } = {}) {
    const fresh = this._catalog && Date.now() - this._catalog.at < CATALOG_TTL_MS;
    if (!force && fresh) return this._catalog.models;
    if (this._catalogInflight) return this._catalogInflight;

    this._catalogInflight = (async () => {
      try {
        const cred = await getCredential();
        const res = await fetch(`${cred.baseUrl}/models`, {
          method: "GET",
          headers: {
            Accept: "application/json",
            token: cred.session,
            Authorization: `Bearer ${cred.session}`,
            ...buildIdentityHeaders(null),
          },
          signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
        });
        if (res.status === 401) {
          invalidateCredential(cred.session);
          throw new Error("网关凭证已失效（401）");
        }
        if (!res.ok) throw new Error(`GET /models → HTTP ${res.status}`);
        const payload = await res.json();
        const rows = Array.isArray(payload?.data) ? payload.data : [];
        const models = rows.map(normalizeLoomyModel).filter(Boolean);
        if (models.length === 0) throw new Error("网关返回了空模型列表");
        this._catalog = { at: Date.now(), models };
        this._catalogError = null;
        return models;
      } catch (err) {
        this._catalogError = err.message;
        // Keep serving the last good catalog if we have one; otherwise expose why.
        if (!this._catalog) console.error(`  [loomy] 模型列表获取失败: ${err.message}`);
        return this._catalog?.models || [];
      } finally {
        this._catalogInflight = null;
      }
    })();

    return this._catalogInflight;
  }

  /** Fire-and-forget warm-up so `claimsModel` works on the first request. */
  warmCatalog() {
    this.listModels().catch(() => {});
  }

  // ─── account credit (积分) ─────────────────────────────────────────
  /**
   * GET {gateway}{path} with the Core session; one retry after a 401 so a
   * credential that expired mid-flight does not surface as an account error.
   *
   * Loomy's business API answers 200 with `{code, desc, data}` (`000000` = OK),
   * so HTTP status alone is not enough — `code` decides.
   */
  async _gatewayGet(path) {
    let lastError;
    for (let attempt = 0; attempt < 2; attempt++) {
      const cred = await getCredential();
      let res;
      try {
        res = await fetch(`${this.baseURL}${path}`, {
          headers: {
            Accept: "application/json",
            token: cred.session,
            ...buildIdentityHeaders(null),
          },
          signal: AbortSignal.timeout(CREDIT_TIMEOUT_MS),
        });
      } catch (err) {
        lastError = new Error(`Loomy 网关不可达（${path}）: ${err.message}`);
        lastError.status = 502;
        throw lastError;
      }

      const text = await res.text();
      let payload = null;
      try {
        payload = JSON.parse(text);
      } catch {
        /* non-JSON body — treated below */
      }

      if (res.status === 401) {
        invalidateCredential(cred.session);
        if (attempt === 0) continue; // re-mint once, then give up
        lastError = new Error("Loomy 网关凭证已失效（401）");
        lastError.status = 401;
        throw lastError;
      }

      const code = payload?.code;
      if (code && code !== "000000") {
        lastError = new Error(
          `Loomy 网关错误（${code}）: ${payload.desc || payload.message || "unknown"}`,
        );
        lastError.code = code;
        lastError.status = /^(100002|020002)$/.test(String(code)) ? 401 : 502;
        throw lastError;
      }
      if (!res.ok) {
        lastError = new Error(
          `Loomy 网关 HTTP ${res.status}: ${text.replace(/\s+/g, " ").slice(0, 200)}`,
        );
        lastError.status = res.status;
        throw lastError;
      }
      return payload?.data ?? null;
    }
    throw lastError;
  }

  /**
   * Points snapshot: balance, today's burn, recent ledger.
   *
   * Cached for LOOMY_CREDIT_TTL_MS; pass `refresh` to bypass. Ledger size is
   * clamped to the gateway's page limit (100).
   */
  async getCredit({ refresh = false, limit = 20 } = {}) {
    const size = Math.min(Math.max(Math.trunc(Number(limit)) || 20, 1), 100);
    if (!refresh && this._credit && Date.now() - this._credit.at < CREDIT_TTL_MS) {
      return {
        ...this._credit.value,
        cached: true,
        fetchedAt: new Date(this._credit.at).toISOString(),
      };
    }

    const [records, activation] = await Promise.all([
      this._gatewayGet(`/points/records?pageSize=${size}&pageNo=1`),
      // Activation is a nice-to-have; a failure there must not fail the call.
      this._gatewayGet("/points/activation").catch(() => null),
    ]);

    const value = summarizeCredit(records, { size, activation });
    this._credit = { at: Date.now(), value };
    return { ...value, cached: false, fetchedAt: new Date(this._credit.at).toISOString() };
  }

  /** Masked status for /health. */
  describe() {
    return {
      name: this.name,
      baseURL: this.baseURL,
      models: this._catalog?.models?.length ?? 0,
      catalogError: this._catalogError,
      credential: describeCredential(),
    };
  }
}
