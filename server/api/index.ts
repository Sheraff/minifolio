import type { Handler } from "hono";
import { fetchTanstackArticles } from "./articles.ts";
import { fetchLabProjects } from "./projects.ts";
import { publicLog } from "#server/public-logs.ts";
import { isHealthy, notListening } from "#server/health.ts";
import { factory, type AppEnv } from "#server/factory.ts";
import type { GitHubService } from "../github/types.ts";

const CACHE_FOR_AN_HOUR = "public, max-age=3600";

/**
 * Answers the JSON that `load` returns, cached for an hour. When `load` fails,
 * answers `errorMessage` with a 502, not cached. A HEAD request does not load
 * anything.
 *
 * TODO: write it with `defineHandler()` from `hono/handler` once that is no
 * longer experimental (https://github.com/Sheraff/minifolio/issues/18).
 */
function cachedJson(
	load: () => Promise<unknown>,
	errorMessage: string,
): Handler<AppEnv> {
	return async (c) => {
		if (c.req.method === "HEAD") {
			c.header("Cache-Control", CACHE_FOR_AN_HOUR);
			return c.body(null);
		}
		try {
			const data = await load();
			c.header("Cache-Control", CACHE_FOR_AN_HOUR);
			return c.json(data);
		} catch (error) {
			console.error(error);
			publicLog("[api] unknown error");
			c.header("Cache-Control", "no-store");
			return c.json({ error: errorMessage }, 502);
		}
	};
}

const HEALTHY = { ok: true } as const;

export function api(github: GitHubService) {
	const app = factory.createApp();

	// 503 until every server this process started (web, SSH, finger, git)
	// listens. Asked by the container's health check.
	app.get("/health", (c) => {
		c.header("Cache-Control", "no-store");
		if (isHealthy()) return c.json(HEALTHY);
		return c.json({ ok: false, notListening: notListening() }, 503);
	});

	app.get(
		"/projects",
		cachedJson(fetchLabProjects, "Unable to load projects"),
	);
	app.get(
		"/github/contributions",
		cachedJson(github.getContributions, "Unable to load GitHub contributions"),
	);
	app.get(
		"/github/repositories",
		cachedJson(
			github.getRepositories,
			"Unable to load contributed GitHub repositories",
		),
	);
	app.get(
		"/articles/tanstack",
		cachedJson(fetchTanstackArticles, "Unable to load TanStack articles"),
	);

	// Unknown API routes end here, so they never reach the client's HTML.
	app.get("*", (c) => {
		publicLog("[api] 404");
		return c.notFound();
	});

	return app;
}
