import type { CodexQuotaState, CodexQuotaWindow } from "../../shared/types";

const MAX_STATUS_LENGTH = 4096;
const FIVE_HOUR_SECONDS = 5 * 60 * 60;
const WEEK_SECONDS = 7 * 24 * 60 * 60;
type CodexQuotaUnavailableReason =
	| "not-logged-in"
	| "request-failed"
	| "unsupported-response";

function isUnavailableReason(value: unknown): value is CodexQuotaUnavailableReason {
	return value === "not-logged-in" || value === "request-failed" || value === "unsupported-response";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseWindow(value: unknown, durationSeconds: number): CodexQuotaWindow | undefined {
	if (!isRecord(value) || value.durationSeconds !== durationSeconds) return undefined;
	const usedPercent = value.usedPercent;
	const resetAt = value.resetAt;
	if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) {
		return undefined;
	}
	if (resetAt !== null && (typeof resetAt !== "number" || !Number.isSafeInteger(resetAt) || resetAt <= 0)) {
		return undefined;
	}
	return { usedPercent, resetAt };
}

/** Validate and reduce the pi extension's RPC status payload to the shared UI contract. */
export function parseCodexQuotaStatus(raw: unknown): CodexQuotaState | undefined {
	if (typeof raw !== "string" || raw.length > MAX_STATUS_LENGTH) return undefined;
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!isRecord(value)) return undefined;
	if (value.status === "unavailable" && isUnavailableReason(value.reason)) {
		return { status: "unavailable", reason: value.reason };
	}
	const checkedAt = value.checkedAt;
	if (value.status !== "available" || typeof checkedAt !== "number" || !Number.isSafeInteger(checkedAt) || checkedAt <= 0 || !Array.isArray(value.windows) || value.windows.length > 8) {
		return undefined;
	}
	let fiveHour: CodexQuotaWindow | undefined;
	let weekly: CodexQuotaWindow | undefined;
	for (const candidate of value.windows) {
		if (!isRecord(candidate)) continue;
		if (candidate.durationSeconds === FIVE_HOUR_SECONDS) {
			if (fiveHour) return undefined;
			fiveHour = parseWindow(candidate, FIVE_HOUR_SECONDS);
			if (!fiveHour) return undefined;
		} else if (candidate.durationSeconds === WEEK_SECONDS) {
			if (weekly) return undefined;
			weekly = parseWindow(candidate, WEEK_SECONDS);
			if (!weekly) return undefined;
		}
	}
	if (!fiveHour && !weekly) return undefined;
	return {
		status: "available",
		checkedAt,
		...(fiveHour ? { fiveHour } : {}),
		...(weekly ? { weekly } : {}),
	};
}
