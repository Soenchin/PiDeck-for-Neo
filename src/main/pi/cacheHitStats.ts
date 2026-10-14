/**
 * 会话缓存命中率统计（纯函数，无 IO）。生产文件路径在共享 JSONL 索引扫描时累积，
 * 不保留消息正文/图片，也不为状态栏再次读取完整会话。
 * 口径与既有实现一致：统计物理文件中的全部消息，而非仅活动分支。
 */
export type CacheHitStats = {
	latest: number | undefined;
	average: number | undefined;
	sampleCount: number;
	/** 全部消息文本字符数，用于渲染层估算上下文比例。 */
	messageChars?: number;
};
type UsageLike = { input?: number | null; cacheRead?: number | null; cacheWrite?: number | null };

/** 单条 usage → 命中率百分比；无有效 token 数据返回 undefined。 */
export function hitRateFromUsage(usage: UsageLike | undefined): number | undefined {
	if (!usage) return undefined;
	const input = usage.input ?? 0;
	const cacheRead = usage.cacheRead ?? 0;
	const cacheWrite = usage.cacheWrite ?? 0;
	const promptTokens = input + cacheRead + cacheWrite;
	if (promptTokens <= 0) return undefined;
	return (cacheRead / promptTokens) * 100;
}

function record(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object");
}

/** 标量累积器属于文件快照；追加构建必须拷贝，不能修改旧快照。 */
export type CacheHitStatsAccumulator = {
	latest: number | undefined;
	rateSum: number;
	sampleCount: number;
	messageChars: number;
};
/** 为新的文件快照创建独立统计状态。 */
export function createCacheHitStatsAccumulator(): CacheHitStatsAccumulator {
	return { latest: undefined, rateSum: 0, sampleCount: 0, messageChars: 0 };
}

/** 在已解析的单行上提取标量；图片内容不进入索引或统计缓存。 */
export function accumulateCacheHitStats(stats: CacheHitStatsAccumulator, entry: unknown): void {
	if (!record(entry) || !record(entry.message)) return;
	const message = entry.message;
	if (typeof message.text === "string") stats.messageChars += message.text.length;
	if (Array.isArray(message.content)) {
		for (const part of message.content) {
			if (record(part) && part.type === "text" && typeof part.text === "string") stats.messageChars += part.text.length;
		}
	}
	if (message.role !== "assistant" || !record(message.usage)) return;
	const usage = message.usage;
	const rate = hitRateFromUsage({
		input: typeof usage.input === "number" ? usage.input : undefined,
		cacheRead: typeof usage.cacheRead === "number" ? usage.cacheRead : undefined,
		cacheWrite: typeof usage.cacheWrite === "number" ? usage.cacheWrite : undefined,
	});
	if (rate === undefined || !Number.isFinite(rate)) return;
	stats.latest = rate;
	stats.rateSum += rate;
	stats.sampleCount++;
}

/** 只返回统计值，不向调用方泄露可变累积器。 */
export function finishCacheHitStats(stats: CacheHitStatsAccumulator): CacheHitStats {
	return {
		latest: stats.latest,
		average: stats.sampleCount ? stats.rateSum / stats.sampleCount : undefined,
		sampleCount: stats.sampleCount,
		messageChars: stats.messageChars,
	};
}

/** 兼容已有小文本快照的纯函数；生产文件读取只能走共享有界索引。 */
export function computeCacheHitStats(raw: string): CacheHitStats {
	const stats = createCacheHitStatsAccumulator();
	for (const line of raw.split(/\r?\n/)) {
		let entry: unknown;
		try { entry = JSON.parse(line); } catch { continue; }
		accumulateCacheHitStats(stats, entry);
	}
	return finishCacheHitStats(stats);
}
