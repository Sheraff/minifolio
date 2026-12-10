import { Context, Hono } from "hono";
import { fetchTanstackArticles } from "./articles.ts";
import { fetchLabProjects } from "./projects.ts";
import { publicLog } from "#server/public-logs.ts";
import { isHealthy, notListening } from "#server/health.ts";
import type { GitHubService } from "../github/types.ts";

async function respond(
	c: Context,
	fetcher: () => Promise<unknown>,
	errorMessage: string,
) {
	if (c.req.method === "HEAD") {
		c.header("Cache-Control", "public, max-age=3600");
		return new Response(null, c.res);
	}
	try {
		const data = await fetcher();
		c.header("Cache-Control", "public, max-age=3600");
		return c.json(data);
	} catch (error) {
		console.error(error);
		publicLog("[api] unknown error")
		c.header("Cache-Control", "no-store");
		return c.json({ error: errorMessage }, 502);
	}
}

const HEALTHY = { ok: true } as const;

export function api(github: GitHubService) {
	const app = new Hono();

	// 503 until every server this process started (web, SSH, finger, git)
	// listens. Asked by the container's health check.
	app.get("/health", (c) => {
		c.header("Cache-Control", "no-store");
		if (isHealthy()) return c.json(HEALTHY);
		return c.json({ ok: false, notListening: notListening() }, 503);
	});

	app.get("/projects", async (c) =>
		respond(c, fetchLabProjects, "Unable to load projects"),
	);
	app.get("/github/contributions", async (c) =>
		respond(
			c,
			github.getContributions,
			"Unable to load GitHub contributions",
		),
	);
	app.get("/github/repositories", async (c) =>
		respond(
			c,
			github.getRepositories,
			"Unable to load contributed GitHub repositories",
		),
	);
	app.get("/articles/tanstack", async (c) =>
		respond(c, fetchTanstackArticles, "Unable to load TanStack articles"),
	);

	app.get("*", (c) => {
		publicLog("[api] 404")
		return c.notFound()
	});

	return app;
}
