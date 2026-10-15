import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadTsCommonJs } from "./helpers/loadTsCommonJs.mjs";

const { parseCodexQuotaStatus } = loadTsCommonJs("src/main/pi/codexQuota.ts");
const { getCodexAccountId, parseCodexQuotaResponse } = loadTsCommonJs("resources/extensions/pi-deck-codex-quota.ts");

function codexToken(accountId = "acct-123") {
  const payload = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } })).toString("base64url");
  return `header.${payload}.signature`;
}

test("Codex endpoint response identifies quota windows by duration", () => {
  const snapshot = parseCodexQuotaResponse({
    rate_limit: {
      primary_window: { used_percent: 63, limit_window_seconds: 18000, reset_at: 1_797_001_000 },
      secondary_window: { used_percent: 14, limit_window_seconds: 604800, reset_at: 1_797_100_000 },
    },
  }, 1_797_000_000_000);
  assert.equal(snapshot?.status, "available");
  assert.equal(snapshot?.windows[0]?.durationSeconds, 18000);
  assert.equal(snapshot?.windows[1]?.durationSeconds, 604800);
  assert.equal(snapshot?.windows[0]?.usedPercent, 63);
});

test("Codex endpoint response rejects malformed and duplicate known windows", () => {
  assert.equal(parseCodexQuotaResponse({ rate_limit: { primary_window: { used_percent: 101, limit_window_seconds: 18000 } } }), undefined);
  assert.equal(parseCodexQuotaResponse({ rate_limit: { primary_window: { used_percent: 2, limit_window_seconds: 18000 }, secondary_window: { used_percent: 3, limit_window_seconds: 18000 } } }), undefined);
  assert.equal(parseCodexQuotaResponse({ rate_limit: { primary_window: null, secondary_window: null } }), undefined);
});

test("Codex account id reads only the account claim from a JWT payload", () => {
  assert.equal(getCodexAccountId(codexToken()), "acct-123");
  assert.equal(getCodexAccountId("not-a-jwt"), undefined);
});

test("RPC quota status accepts only bounded 5-hour and weekly windows", () => {
  const parsed = parseCodexQuotaStatus(JSON.stringify({
    status: "available",
    checkedAt: 1_797_000_000_000,
    windows: [
      { durationSeconds: 604800, usedPercent: 14, resetAt: 1_797_100_000 },
      { durationSeconds: 18000, usedPercent: 63, resetAt: 1_797_001_000 },
      { durationSeconds: 86400, usedPercent: 99, resetAt: 1_797_002_000 },
    ],
  }));
  assert.equal(parsed?.fiveHour?.usedPercent, 63);
  assert.equal(parsed?.weekly?.usedPercent, 14);
  assert.equal(parsed?.fiveHour?.resetAt, 1_797_001_000);
  assert.equal(parsed?.weekly?.resetAt, 1_797_100_000);
});

test("RPC quota status preserves zero usage and explicit unavailable reasons", () => {
  const available = parseCodexQuotaStatus(JSON.stringify({
    status: "available",
    checkedAt: 1_797_000_000_000,
    windows: [{ durationSeconds: 18000, usedPercent: 0, resetAt: null }],
  }));
  assert.equal(available?.fiveHour?.usedPercent, 0);
  assert.equal(available?.weekly, undefined);
  assert.equal(parseCodexQuotaStatus(JSON.stringify({
    status: "unavailable", reason: "not-logged-in",
  }))?.reason, "not-logged-in");
});

test("RPC quota status rejects malformed, unsafe, and oversized payloads", () => {
  for (const raw of [
    "not-json",
    "x".repeat(4097),
    JSON.stringify({ status: "available", windows: [{ durationSeconds: 18000, usedPercent: 101 }] }),
    JSON.stringify({ status: "available", windows: [{ durationSeconds: 18000, usedPercent: NaN }] }),
    JSON.stringify({ status: "available", windows: [{ durationSeconds: 18000, usedPercent: 20, resetAt: -1 }] }),
    JSON.stringify({ status: "available", checkedAt: "yesterday", windows: [] }),
  ]) assert.equal(parseCodexQuotaStatus(raw), undefined);
});

test("RPC extension fetches quota with pi Codex auth and publishes only sanitized windows", async () => {
  let request;
  const ext = loadTsCommonJs("resources/extensions/pi-deck-codex-quota.ts", {
    globals: {
      fetch: async (url, options) => {
        request = { url, options };
        return { ok: true, json: async () => ({ rate_limit: {
          primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_at: 1_797_001_000 },
          secondary_window: { used_percent: 14, limit_window_seconds: 604800, reset_at: 1_797_100_000 },
        } }) };
      },
    },
  });
  const handlers = new Map();
  ext.default({ on: (event, handler) => handlers.set(event, handler) });
  const status = [];
  const ctx = {
    mode: "rpc",
    model: { provider: "openai-codex" },
    modelRegistry: { getProviderAuth: async () => ({ auth: { apiKey: codexToken() } }) },
    ui: { setStatus: (key, value) => status.push({ key, value }) },
  };
  await handlers.get("session_start")({}, ctx);
  assert.equal(request.url, "https://chatgpt.com/backend-api/wham/usage");
  assert.equal(request.options.redirect, "error");
  assert.equal(request.options.headers["ChatGPT-Account-Id"], "acct-123");
  assert.equal(status.at(-1).key, "pideck.codexQuota");
  const published = JSON.parse(status.at(-1).value);
  assert.equal(published.status, "available");
  assert.equal(published.windows[0].usedPercent, 0);
  assert.equal(JSON.stringify(published).includes("signature"), false);
  assert.ok(handlers.has("session_shutdown"));
});

test("RPC extension turns provider failures into a fixed unavailable status", async () => {
  const ext = loadTsCommonJs("resources/extensions/pi-deck-codex-quota.ts", {
    globals: {
      fetch: async () => ({ ok: false, status: 401, json: async () => ({ secret: "must not escape" }) }),
    },
  });
  const handlers = new Map();
  ext.default({ on: (event, handler) => handlers.set(event, handler) });
  const status = [];
  const ctx = {
    mode: "rpc",
    model: { provider: "openai-codex" },
    modelRegistry: { getProviderAuth: async () => ({ auth: { apiKey: codexToken() } }) },
    ui: { setStatus: (key, value) => status.push({ key, value }) },
  };
  await handlers.get("session_start")({}, ctx);
  const payload = status.at(-1).value;
  assert.equal(JSON.parse(payload).reason, "request-failed");
  assert.equal(payload.includes("must not escape"), false);
  assert.equal(payload.includes("signature"), false);
});

test("runtime state merge keeps quota patches and accepts explicit clearing", () => {
  const { mergeAgentRuntimeState } = loadTsCommonJs("src/renderer/src/utils/agentRuntimeState.ts");
  const quota = { status: "available", checkedAt: 1_797_000_000_000, fiveHour: { usedPercent: 0, resetAt: null } };
  const current = { provider: "openai-codex", codexQuota: quota, isStreaming: false };
  const patched = mergeAgentRuntimeState(current, { codexQuota: quota });
  assert.equal(patched.codexQuota, quota);
  const cleared = mergeAgentRuntimeState(patched, { codexQuota: undefined });
  assert.equal(cleared.codexQuota, undefined);
});

test("quota rows are shown only for Codex and have localized labels", () => {
  const meter = readFileSync("src/renderer/src/components/session/SessionContextMeter.tsx", "utf8");
  const rows = readFileSync("src/renderer/src/components/session/CodexQuotaRows.tsx", "utf8");
  const zh = readFileSync("src/renderer/src/i18n/rendererCopy.zh-CN.ts", "utf8");
  const en = readFileSync("src/renderer/src/i18n/rendererCopy.en-US.ts", "utf8");
  assert.match(meter, /props\.state\?\.provider === "openai-codex"/);
  assert.match(rows, /data-testid="codex-quota-rows"/);
  for (const key of ["codexQuotaFiveHour", "codexQuotaWeekly", "codexQuotaResetIn", "codexQuotaRemaining", "codexQuotaUnavailable", "codexQuotaNotLoggedIn"]) {
    assert.match(zh, new RegExp(`sessionContext\\.${key}`));
    assert.match(en, new RegExp(`sessionContext\\.${key}`));
  }
  assert.match(rows, /role="progressbar"/);
  assert.match(rows, /100 - window\.usedPercent/);
});

test("RPC extension publishes unavailable instead of fabricated zero when auth is missing", async () => {
  const ext = loadTsCommonJs("resources/extensions/pi-deck-codex-quota.ts", {
    globals: { fetch: async () => { throw new Error("must not fetch"); } },
  });
  const handlers = new Map();
  ext.default({ on: (event, handler) => handlers.set(event, handler) });
  const status = [];
  const ctx = {
    mode: "rpc",
    model: { provider: "openai-codex" },
    modelRegistry: { getProviderAuth: async () => undefined },
    ui: { setStatus: (key, value) => status.push({ key, value }) },
  };
  await handlers.get("session_start")({}, ctx);
  assert.equal(JSON.parse(status.at(-1).value).reason, "not-logged-in");
});

test("RPC extension clears quota on unsupported models without resolving auth", async () => {
  const ext = loadTsCommonJs("resources/extensions/pi-deck-codex-quota.ts", {
    globals: { fetch: async () => { throw new Error("must not fetch"); } },
  });
  const handlers = new Map();
  ext.default({ on: (event, handler) => handlers.set(event, handler) });
  const status = [];
  const ctx = {
    mode: "rpc",
    model: { provider: "anthropic" },
    modelRegistry: { getProviderAuth: async () => { throw new Error("must not resolve"); } },
    ui: { setStatus: (key, value) => status.push({ key, value }) },
  };
  await handlers.get("model_select")({}, ctx);
  assert.deepEqual(status.at(-1), { key: "pideck.codexQuota", value: undefined });
});
