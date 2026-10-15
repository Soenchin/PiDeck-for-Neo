import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const STATUS_KEY = "pideck.codexQuota";
const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const FIVE_HOUR_SECONDS = 5 * 60 * 60;
const WEEK_SECONDS = 7 * 24 * 60 * 60;
const REFRESH_INTERVAL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 12_000;

type QuotaWindow = { durationSeconds: number; usedPercent: number; resetAt: number | null };
type QuotaSnapshot =
	| { status: "available"; checkedAt: number; windows: QuotaWindow[] }
	| { status: "unavailable"; reason: "not-logged-in" | "request-failed" | "unsupported-response" };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Extract only the ChatGPT account id claim; never expose or persist the token. */
export function getCodexAccountId(token: string): string | undefined {
	try {
		const payload: unknown = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString());
		if (!isRecord(payload)) return undefined;
		const auth = payload["https://api.openai.com/auth"];
		if (!isRecord(auth) || typeof auth.chatgpt_account_id !== "string") return undefined;
		const accountId = auth.chatgpt_account_id;
		if (accountId.length === 0 || accountId.length > 256 || !/^[A-Za-z0-9._:-]+$/.test(accountId)) return undefined;
		return accountId;
	} catch {
		return undefined;
	}
}

function parseWindow(value: unknown): QuotaWindow | undefined {
	if (!isRecord(value)) return undefined;
	const durationSeconds = value.limit_window_seconds;
	const usedPercent = value.used_percent;
	const resetAt = value.reset_at;
	if (durationSeconds !== FIVE_HOUR_SECONDS && durationSeconds !== WEEK_SECONDS) return undefined;
	if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) return undefined;
	if (resetAt != null && (typeof resetAt !== "number" || !Number.isSafeInteger(resetAt) || resetAt <= 0)) return undefined;
	return { durationSeconds, usedPercent, resetAt: resetAt == null ? null : resetAt };
}

/** Convert undocumented endpoint data into a tiny allowlisted payload for stdio RPC. */
export function parseCodexQuotaResponse(value: unknown, checkedAt = Date.now()): QuotaSnapshot | undefined {
	if (!isRecord(value) || !isRecord(value.rate_limit)) return undefined;
	const rateLimit = value.rate_limit;
	const rawWindows = [rateLimit.primary_window, rateLimit.secondary_window];
	const windows: QuotaWindow[] = [];
	for (const rawWindow of rawWindows) {
		if (rawWindow == null) continue;
		const window = parseWindow(rawWindow);
		if (!window || windows.some((existing) => existing.durationSeconds === window.durationSeconds)) return undefined;
		windows.push(window);
	}
	if (windows.length === 0) return undefined;
	return { status: "available", checkedAt, windows };
}

async function fetchQuota(token: string, accountId: string, signal: AbortSignal): Promise<QuotaSnapshot> {
	try {
		const response = await fetch(USAGE_URL, {
			headers: {
				Authorization: `Bearer ${token}`,
				"ChatGPT-Account-Id": accountId,
			},
			redirect: "error",
			signal,
		});
		if (!response.ok) return { status: "unavailable", reason: "request-failed" };
		const parsed = parseCodexQuotaResponse(await response.json());
		return parsed ?? { status: "unavailable", reason: "unsupported-response" };
	} catch {
		// Do not forward provider exceptions: they can contain request details.
		return { status: "unavailable", reason: "request-failed" };
	}
}

function publish(ctx: ExtensionContext, snapshot: QuotaSnapshot | undefined): void {
	ctx.ui.setStatus(STATUS_KEY, snapshot === undefined ? undefined : JSON.stringify(snapshot));
}

export default function (pi: ExtensionAPI): void {
	let generation = 0;
	let lastAccountId: string | undefined;
	let lastFetchedAt = 0;
	let lastSnapshot: QuotaSnapshot | undefined;
	let activeRequest: AbortController | undefined;

	const refresh = async (_event: unknown, ctx: ExtensionContext): Promise<void> => {
		const currentGeneration = ++generation;
		activeRequest?.abort();
		activeRequest = undefined;
		if (ctx.mode !== "rpc" || ctx.model?.provider !== "openai-codex") {
			lastAccountId = undefined;
			lastSnapshot = undefined;
			publish(ctx, undefined);
			return;
		}

		let token: string | undefined;
		try {
			token = (await ctx.modelRegistry.getProviderAuth("openai-codex"))?.auth.apiKey;
		} catch {
			if (currentGeneration === generation) {
				lastAccountId = undefined;
				lastSnapshot = { status: "unavailable", reason: "request-failed" };
				lastFetchedAt = Date.now();
				publish(ctx, lastSnapshot);
			}
			return;
		}
		if (currentGeneration !== generation) return;
		if (!token) {
			lastAccountId = undefined;
			lastSnapshot = { status: "unavailable", reason: "not-logged-in" };
			publish(ctx, lastSnapshot);
			return;
		}
		const accountId = getCodexAccountId(token);
		if (!accountId) {
			lastAccountId = undefined;
			lastSnapshot = { status: "unavailable", reason: "not-logged-in" };
			publish(ctx, lastSnapshot);
			return;
		}
		if (accountId === lastAccountId && lastSnapshot && Date.now() - lastFetchedAt < REFRESH_INTERVAL_MS) {
			publish(ctx, lastSnapshot);
			return;
		}

		lastAccountId = accountId;
		const controller = new AbortController();
		activeRequest = controller;
		const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
		try {
			const snapshot = await fetchQuota(token, accountId, controller.signal);
			if (currentGeneration !== generation) return;
			lastFetchedAt = Date.now();
			lastSnapshot = snapshot;
			publish(ctx, snapshot);
		} finally {
			clearTimeout(timeout);
			if (activeRequest === controller) activeRequest = undefined;
		}
	};

	pi.on("session_start", refresh);
	pi.on("model_select", refresh);
	pi.on("agent_settled", refresh);
	pi.on("session_shutdown", (_event, ctx) => {
		generation++;
		activeRequest?.abort();
		activeRequest = undefined;
		lastAccountId = undefined;
		lastSnapshot = undefined;
		publish(ctx, undefined);
	});
}
