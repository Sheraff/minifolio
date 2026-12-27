// Limits for the raw socket servers (SSH, git, finger), which accept only a few
// connections at a time. A connection takes one of those slots until its socket
// is destroyed, so no socket may rely on the other side to get there.

import type { Server, Socket } from "node:net";
import { publicLog } from "../public-logs.ts";

/** How long the other side has to close its half once we have closed ours. */
export const HALF_CLOSED_TIMEOUT_MS = 5_000;
const LIMIT_LOG_INTERVAL_MS = 60_000;

/**
 * Guarantees that `socket` is destroyed, whatever the other side does and
 * whichever code ends the connection:
 * - `HALF_CLOSED_TIMEOUT_MS` after our side is closed. `socket.end()` only
 *   closes our half: a peer that never closes its own would otherwise keep the
 *   socket in FIN_WAIT2 for as long as this process holds it.
 * - `maxAgeMs` after the connection in any case, for example when the peer
 *   stops reading and our last bytes, and so our close, cannot be sent.
 */
export function guardSocket(socket: Socket, maxAgeMs: number) {
	const destroy = () => void socket.destroy();
	const maxAge = setTimeout(destroy, maxAgeMs).unref();
	let halfClosed: NodeJS.Timeout | undefined;
	// "finish" and not the call to `end()`: a slow reader may still be receiving
	// what was written before.
	socket.once("finish", () => {
		if (socket.destroyed) return;
		halfClosed = setTimeout(destroy, HALF_CLOSED_TIMEOUT_MS).unref();
	});
	socket.once("close", () => {
		clearTimeout(maxAge);
		clearTimeout(halfClosed);
	});
}

/**
 * Accepts at most `max` connections at a time. Node closes the others without
 * calling the connection handler, so they are logged here, at most once a
 * minute.
 */
export function limitConnections(server: Server, name: string, max: number) {
	server.maxConnections = max;
	let lastLogAt = -Infinity;
	let refused = 0;
	server.on("drop", (peer) => {
		refused++;
		const now = Date.now();
		if (now - lastLogAt < LIMIT_LOG_INTERVAL_MS) return;
		publicLog(`[WARN] ${name} connection limit reached`);
		console.warn(
			`[${name}] all ${max} connections in use, refused ${refused} since the last report, latest from ${peer?.remoteAddress ?? "unknown"}`,
		);
		lastLogAt = now;
		refused = 0;
	});
}
