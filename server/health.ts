// Which of the servers started by this process are listening, for /api/health.
//
// Two bit masks: the servers this process was asked to start, and those that
// listen. Every server is expected up front, before any of them listens:
// otherwise the health route could answer "ok" while a server that starts
// later is not counted yet.

const BITS = { web: 1, finger: 2, ssh: 4, git: 8 } as const;
export type ServerName = keyof typeof BITS;

let expected = 0;
let listening = 0;

type Listener = {
	listen(port: number): unknown;
	on(event: "error", listener: (error: Error) => void): unknown;
	once(event: "listening" | "close", listener: () => void): unknown;
};

export function expectServer(name: ServerName) {
	expected |= BITS[name];
}

/**
 * Starts `server` on `port` and tracks whether it listens.
 *
 * An error before the server listens (the port is taken, or not allowed) is
 * fatal: `onFatal` is called, to stop the process. Errors after that are left
 * to the server's own handlers.
 */
export function listen(
	name: ServerName,
	server: Listener,
	port: number,
	onFatal: (error: Error) => void,
) {
	const bit = BITS[name];
	expected |= bit;
	server.on("error", (error) => {
		if (!(listening & bit)) onFatal(error);
	});
	server.once("listening", () => {
		listening |= bit;
	});
	server.once("close", () => {
		listening &= ~bit;
	});
	server.listen(port);
}

export function isHealthy() {
	return listening === expected;
}

/** The expected servers that do not listen, for the answer when unhealthy. */
export function notListening() {
	const missing = expected & ~listening;
	return (Object.keys(BITS) as ServerName[]).filter((name) => missing & BITS[name]);
}

/** For tests only. */
export function resetHealth() {
	expected = 0;
	listening = 0;
}
