import * as v from "valibot";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import path from "node:path";
import { publicLog } from "./public-logs.ts";
import { registerShutdownManager, shutdownWithError } from "./utils/shutdown.ts";
import { expectServer, listen } from "./health.ts";

// Shown by ps, top and btop in place of Node's `node-MainThread`.
process.title = "minifolio";

const parsed = parseArgs({
	options: {
		dev: {
			type: "boolean",
			default: false,
		},
		port: {
			type: "string",
		},
		finger: {
			type: "string",
		},
		ssh: {
			type: "string",
		},
		git: {
			type: "string",
		},
	},
});

const isDev = parsed.values.dev === true;
const portSchema = v.pipe(v.string(), v.toNumber(), v.number(), v.integer());

const shutdownRoot = registerShutdownManager();

const webPort = v.safeParse(portSchema, parsed.values.port ?? process.env.PORT);
const fingerPort = v.safeParse(portSchema, parsed.values.finger);
const sshPort = v.safeParse(portSchema, parsed.values.ssh);
const gitPort = v.safeParse(portSchema, parsed.values.git);
// The metrics listener never takes a port configured for one of these.
const appPorts = [webPort, fingerPort, sshPort, gitPort].flatMap((port) => (port.success ? [port.output] : []));

// /api/health answers "ok" only once all of these listen.
if (webPort.success) expectServer("web");
if (fingerPort.success) expectServer("finger");
if (sshPort.success) expectServer("ssh");
if (gitPort.success) expectServer("git");

function onListenError(name: string, port: number) {
	return (error: Error) => {
		publicLog(`[root] ${name} server could not start`);
		shutdownWithError(`${name} server could not listen on :${port}: ${error.message}`);
	};
}

if (webPort.success) {
	const port = webPort.output;
	const { createDatabase } = await import("./database/index.ts");
	const { createWebServer } = await import("./web.ts");
	const serverDir = fileURLToPath(new URL(".", import.meta.url));
	const stateRoot = process.env.XDG_STATE_HOME ?? path.join(homedir(), ".local", "state");
	const databasePath = process.env.MINIFOLIO_DATABASE_PATH ?? path.join(
		stateRoot,
		"minifolio",
		isDev ? "development.sqlite" : "production.sqlite",
	);
	const migrationsFolder = path.resolve(serverDir, isDev ? "../drizzle" : "../../drizzle");
	const database = createDatabase(databasePath, migrationsFolder);
	const databaseScope = shutdownRoot.child("database", {
		close: async ({ childrenClosed }) => {
			await childrenClosed;
			database.close();
			databaseScope.done();
		},
	});
	const server = await createWebServer(isDev, serverDir, database.db, databaseScope);
	if (server) {
		server.once("listening", () => {
			console.log(`http://localhost:${port}`);
		});
		listen("web", server, port, onListenError("web", port));
		publicLog("[root] http server started");
	}
	// Off unless METRICS_PORT is set, and off on any app port. Never part of
	// /api/health, never fatal.
	const { startMetricsServer } = await import("./metrics.ts");
	startMetricsServer(process.env, shutdownRoot, appPorts);
}

if (fingerPort.success) {
	const port = fingerPort.output;
	const { createFingerServer } = await import("./finger.ts");
	const server = createFingerServer(shutdownRoot);
	if (server) {
		server.once("listening", () => {
			console.log(`Finger server listening on :${port}`);
		});
		listen("finger", server, port, onListenError("finger", port));
		publicLog("[root] finger server started");
	}
}

if (sshPort.success) {
	const port = sshPort.output;
	const { createSshServer } = await import("./ssh.ts");
	const server = createSshServer(isDev, shutdownRoot);
	if (server) {
		server.once("listening", () => {
			console.log(`SSH server listening on :${port}`);
		});
		listen("ssh", server, port, onListenError("ssh", port));
		publicLog("[root] ssh server started");
	}
}

if (gitPort.success) {
	const port = gitPort.output;
	const { createGitServer } = await import("./git.ts");
	const server = createGitServer(shutdownRoot);
	if (server) {
		server.once("listening", () => {
			console.log(`Git server listening on :${port}`);
		});
		listen("git", server, port, onListenError("git", port));
		publicLog("[root] git server started");
	}
}
