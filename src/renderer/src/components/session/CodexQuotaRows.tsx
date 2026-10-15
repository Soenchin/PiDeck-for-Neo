import type { CodexQuotaState, CodexQuotaWindow } from "../../../../shared/types";
import { t } from "../../i18n";

type Props = { quota?: CodexQuotaState };

function resetAfter(resetAt: number | null, weekly: boolean): string {
	if (resetAt === null) return t("sessionContext.codexQuotaResetUnknown");
	const remainingMinutes = Math.max(0, Math.floor((resetAt * 1000 - Date.now()) / 60_000));
	if (remainingMinutes === 0) return t("sessionContext.codexQuotaResetSoon");
	if (weekly) {
		return `${Math.floor(remainingMinutes / 1_440)}d ${Math.floor((remainingMinutes % 1_440) / 60)}h`;
	}
	return t("sessionContext.codexQuotaResetIn", {
		hours: Math.floor(remainingMinutes / 60),
		minutes: remainingMinutes % 60,
	});
}

function quotaStatus(quota: CodexQuotaState | undefined): string {
	if (quota?.status === "unavailable" && quota.reason === "not-logged-in") {
		return t("sessionContext.codexQuotaNotLoggedIn");
	}
	return t("sessionContext.codexQuotaUnavailable");
}

function QuotaLimit({ label, quota, window, weekly = false }: {
	label: string;
	quota: CodexQuotaState | undefined;
	window: CodexQuotaWindow | undefined;
	weekly?: boolean;
}) {
	if (quota?.status !== "available" || !window) {
		return (
			<section className="text-text-secondary">{quotaStatus(quota)}</section>
		);
	}

	const remaining = Math.max(0, Math.min(100, 100 - window.usedPercent));
	return (
		<section className="space-y-1">
			<div className="flex items-center justify-between gap-3 text-text-secondary">
				<span>{resetAfter(window.resetAt, weekly)}</span>
				<span className="shrink-0 tabular-nums">{t("sessionContext.codexQuotaRemaining", { percent: remaining })}</span>
			</div>
			<div
				role="progressbar"
				aria-label={label}
				aria-valuemin={0}
				aria-valuemax={100}
				aria-valuenow={remaining}
				className="h-1.5 overflow-hidden rounded-full bg-muted"
			>
				<div className="h-full rounded-full bg-foreground" style={{ width: `${remaining}%` }} />
			</div>
		</section>
	);
}

/** Two compact account-level quota meters, visually distinct from session context tokens. */
export function CodexQuotaRows({ quota }: Props) {
	const fiveHour = quota?.status === "available" ? quota.fiveHour : undefined;
	const weekly = quota?.status === "available" ? quota.weekly : undefined;
	return (
		<div className="mt-2 space-y-3 border-t border-border pt-2.5" data-testid="codex-quota-rows">
			<QuotaLimit label={t("sessionContext.codexQuotaFiveHour")} quota={quota} window={fiveHour} />
			<QuotaLimit label={t("sessionContext.codexQuotaWeekly")} quota={quota} window={weekly} weekly />
		</div>
	);
}
