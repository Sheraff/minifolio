import { createAdaptorServer } from "@hono/node-server";
import { secureHeaders } from "hono/secure-headers";
import { factory } from "./factory.ts";
import { llms } from "./llms.ts";
import { client, devClient } from "./client.ts";
import { api } from "./api/index.ts";
import { teapot } from "./teapot.ts";
import { publicLogBroadcast } from "./public-logs.ts";
import { uptime } from "./uptime.ts";
import { metrics } from "./metrics.ts";
import type { ShutdownScope } from "./utils/shutdown.ts";
import type { Server } from "node:http";
import type { Database } from "./database/index.ts";
import { createGitHubService } from "./github/service.ts";

/**
 * Security headers for production. Only the headers below are sent: the other
 * defaults of `secureHeaders()` are turned off.
 */
const productionHeaders = secureHeaders({
	contentSecurityPolicy: {
		defaultSrc: ["'self'"],
		baseUri: ["'self'"],
		objectSrc: ["'none'"],
		frameAncestors: ["'none'"],
		formAction: ["'self'"],
		imgSrc: ["'self'", "https:"],
		fontSrc: ["'self'"],
		connectSrc: ["'self'"],
		scriptSrc: ["'self'", "'unsafe-inline'"],
		scriptSrcAttr: ["'none'"],
		styleSrc: ["'self'", "'unsafe-inline'"],
	},
	permissionsPolicy: {
		camera: [],
		microphone: [],
		geolocation: [],
		payment: [],
	},
	referrerPolicy: "strict-origin-when-cross-origin",
	xContentTypeOptions: true,
	crossOriginEmbedderPolicy: false,
	crossOriginOpenerPolicy: false,
	crossOriginResourcePolicy: false,
	originAgentCluster: false,
	strictTransportSecurity: false,
	xDnsPrefetchControl: false,
	xDownloadOptions: false,
	xFrameOptions: false,
	xPermittedCrossDomainPolicies: false,
	xXssProtection: false,
});

export async function createWebServer(
	isDev: boolean,
	serverDir: string,
	db: Database,
	parentScope: ShutdownScope,
) {
	const github = createGitHubService(db, parentScope);
	const app = factory.createApp();

	app.use(async (c, next) => {
		c.header("X-Clacks-Overhead", "GNU Terry Pratchett");
		await next();
	});

	if (!isDev) app.use(productionHeaders);

	// `server` type depends on whether you pass in `createServer` from 'node:http2'
	const server = createAdaptorServer({ fetch: app.fetch }) as Server;
	const scope = github.shutdownScope.child("http server", {
		close: (ctx) => {
			server.close();
			server.closeIdleConnections();
			void ctx.childrenClosed.finally(() => server.closeIdleConnections());
		},
		force: () => server.closeAllConnections(),
	});
	server.once("close", () => scope.done());

	app.route("/", llms(github));
	app.route("/uptime", uptime());
	app.route("/internal/metrics", metrics());
	app.route("/api/brew", teapot());
	app.route("/api", api(github));
	app.route("/events", publicLogBroadcast(scope));

	if (isDev) {
		app.use(await devClient(server, scope));
	} else {
		app.route("/", client(serverDir, scope, github));
	}

	return server;
}
