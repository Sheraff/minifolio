// Cache refresh metrics in Prometheus text 0.0.4, on a private listener that
// is off unless METRICS_PORT is set. A scrape only reads the numbers below:
// it never loads, refreshes or extends a cache.

import { createServer, type Server } from "node:http";
import type { ShutdownScope } from "./utils/shutdown.ts";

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

export function createMetricsServer(caches: Record<string, RefreshStats> = cacheStats) {
	const server = createServer((req, res) => {
		if (req.url !== "/metrics") {
			res.writeHead(404).end();
		} else if (req.method !== "GET") {
			res.writeHead(405, { Allow: "GET" }).end();
		} else {
			const body = renderMetrics(caches);
			res.writeHead(200, {
				"Content-Type": CONTENT_TYPE,
				"Content-Length": Buffer.byteLength(body),
				"Cache-Control": "no-store",
			}).end(body);
		}
	});
	server.headersTimeout = 5_000;
	server.requestTimeout = 5_000;
	server.maxConnections = 8;
	return server;
}

const ALLOWED_HOSTS = ["127.0.0.1", "::1", "0.0.0.0"];

/**
 * The listener's address, or why there is none. It is off without
 * METRICS_PORT, and off when METRICS_PORT is one of `appPorts`, the ports
 * the site's own servers are configured on: those always win, whichever
 * would bind first. METRICS_HOST defaults to loopback; 0.0.0.0 is only for a
 * container whose port is published on the host's loopback.
 */
export function readMetricsConfig(env: NodeJS.ProcessEnv, appPorts: readonly number[] = []) {
	const rawPort = env.METRICS_PORT;
	if (rawPort === undefined || rawPort === "") return { enabled: false } as const;
	const port = /^[1-9][0-9]{0,4}$/.test(rawPort) ? Number(rawPort) : 0;
	if (port < 1 || port > 65535) return { enabled: false, error: "METRICS_PORT must be 1-65535" } as const;
	if (appPorts.includes(port)) {
		return { enabled: false, error: "METRICS_PORT must differ from the web, finger, SSH and git ports" } as const;
	}
	const host = env.METRICS_HOST || "127.0.0.1";
	if (!ALLOWED_HOSTS.includes(host)) {
		return { enabled: false, error: "METRICS_HOST must be 127.0.0.1, ::1 or 0.0.0.0" } as const;
	}
	return { enabled: true, port, host } as const;
}

/**
 * Starts the metrics listener when METRICS_PORT is set. A bad setting, a
 * port in `appPorts` or a port that cannot be bound only logs a warning: the
 * site keeps running.
 */
export function startMetricsServer(
	env: NodeJS.ProcessEnv,
	parentScope: ShutdownScope,
	appPorts: readonly number[],
): Server | undefined {
	const config = readMetricsConfig(env, appPorts);
	if (!config.enabled) {
		if (config.error) console.warn(`[metrics] not started: ${config.error}`);
		return undefined;
	}
	const server = createMetricsServer();
	const scope = parentScope.child("metrics server", {
		close: () => {
			server.close();
			server.closeIdleConnections();
		},
		force: () => server.closeAllConnections(),
	});
	server.once("close", () => scope.done());
	server.once("listening", () => {
		console.log(`Metrics listening on ${config.host}:${config.port}`);
	});
	server.on("error", (error: NodeJS.ErrnoException) => {
		if (server.listening) return;
		console.warn(`[metrics] could not listen on ${config.host}:${config.port}: ${error.code ?? "error"}`);
		scope.done();
	});
	server.listen(config.port, config.host);
	return server;
}
