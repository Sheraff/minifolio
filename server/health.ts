// Which of the servers started by this process are listening, for /api/health.
//
// Every server the process was asked to start is expected up front, before any
// of them listens: otherwise the health route could answer "ok" while a server
// that starts later is not yet in the list.

type Listener = {
	listen(port: number): unknown;
	on(event: "error", listener: (error: Error) => void): unknown;
	once(event: "listening" | "close", listener: () => void): unknown;
};

const servers = new Map<string, boolean>();

export function expectServer(name: string) {
	servers.set(name, false);
}

/**
 * Starts `server` on `port` and tracks whether it listens.
 *
 * An error before the server listens (the port is taken, or not allowed) is
 * fatal: `onFatal` is called, to stop the process. Errors after that are left
 * to the server's own handlers.
 */
export function listen(
	name: string,
	server: Listener,
	port: number,
	onFatal: (error: Error) => void,
) {
	servers.set(name, false);
	let listening = false;
	server.on("error", (error) => {
		if (!listening) onFatal(error);
	});
	server.once("listening", () => {
		listening = true;
		servers.set(name, true);
	});
	server.once("close", () => {
		servers.set(name, false);
	});
	server.listen(port);
}

export function healthStatus() {
	const status = Object.fromEntries(servers);
	const ok = Object.values(status).every(Boolean);
	return { ok, servers: status };
}

/** For tests only. */
export function resetHealth() {
	servers.clear();
}
