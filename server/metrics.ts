// Cache refresh metrics in Prometheus text 0.0.4, served by the web server at
// GET /internal/metrics. A scrape only reads the numbers below: it never
// loads, refreshes or extends a cache.

import { factory } from "./factory.ts";

/** Upper bounds, in seconds, of the refresh duration histogram. */
const DURATION_BUCKETS = [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30] as const;

export const CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

/** When this process started, in Unix seconds. */
const processStartSeconds = Math.round(performance.timeOrigin) / 1000;

export type RefreshStats = {
	/** Unix seconds of the last successful refresh, unknown before the first. */
	lastSuccessSeconds: number | undefined;
	failures: number;
	inProgress: boolean;
	/** Cumulative counts, one per bound of DURATION_BUCKETS. */
	buckets: number[];
	durationSum: number;
	count: number;
};

export function createRefreshStats(): RefreshStats {
	return {
		lastSuccessSeconds: undefined,
		failures: 0,
		inProgress: false,
		buckets: DURATION_BUCKETS.map(() => 0),
		durationSum: 0,
		count: 0,
	};
}

/** One set per in-memory cache. The names are fixed: they are the metric prefixes. */
export const cacheStats = {
	articles: createRefreshStats(),
	projects: createRefreshStats(),
};

/** Marks the start of one fetch attempt and returns its start time. */
export function refreshStarted(stats: RefreshStats) {
	stats.inProgress = true;
	return performance.now();
}

/** Records the end of the attempt started at `startedAt`, successful or not. */
export function refreshFinished(stats: RefreshStats, startedAt: number, ok: boolean) {
	const seconds = Math.max(0, performance.now() - startedAt) / 1000;
	stats.inProgress = false;
	stats.count++;
	stats.durationSum += seconds;
	DURATION_BUCKETS.forEach((bound, i) => {
		if (seconds <= bound) stats.buckets[i]++;
	});
	if (ok) stats.lastSuccessSeconds = Date.now() / 1000;
	else stats.failures++;
}

export function renderMetrics(caches: Record<string, RefreshStats> = cacheStats) {
	const lines = [
		"# TYPE process_start_time_seconds gauge",
		`process_start_time_seconds ${processStartSeconds}`,
	];
	for (const [cache, stats] of Object.entries(caches)) {
		const name = `${cache}_cache`;
		if (stats.lastSuccessSeconds !== undefined) {
			lines.push(
				`# TYPE ${name}_last_success_timestamp_seconds gauge`,
				`${name}_last_success_timestamp_seconds ${stats.lastSuccessSeconds}`,
			);
		}
		const duration = `${name}_refresh_duration_seconds`;
		lines.push(
			`# TYPE ${name}_refresh_failures_total counter`,
			`${name}_refresh_failures_total ${stats.failures}`,
			`# TYPE ${name}_refresh_in_progress gauge`,
			`${name}_refresh_in_progress ${stats.inProgress ? 1 : 0}`,
			`# TYPE ${duration} histogram`,
			...DURATION_BUCKETS.map((bound, i) => `${duration}_bucket{le="${bound}"} ${stats.buckets[i]}`),
			`${duration}_bucket{le="+Inf"} ${stats.count}`,
			`${duration}_sum ${stats.durationSum}`,
			`${duration}_count ${stats.count}`,
		);
	}
	return lines.join("\n") + "\n";
}

/**
 * GET /internal/metrics. Anyone who reaches it can read it: Hive's `/internal`
 * path policy keeps it off the public site.
 */
export function metrics(caches: Record<string, RefreshStats> = cacheStats) {
	const app = factory.createApp();
	// Hono answers HEAD with this handler, without the body.
	app.get("/", (c) =>
		c.body(renderMetrics(caches), 200, { "Content-Type": CONTENT_TYPE, "Cache-Control": "no-store" }),
	);
	app.all("/", (c) => c.body(null, 405, { Allow: "GET, HEAD" }));
	return app;
}
