import { createInterface, type AsyncCompleter } from "node:readline";

export function createSshReadline(
	stream: NodeJS.ReadWriteStream,
	prompt: string,
	completer: AsyncCompleter,
) {
	const rl = createInterface({
		input: stream,
		output: stream,
		terminal: true,
		prompt,
		historySize: 1_000,
		completer,
	});

	function cancelLine(marker: string) {
		rl.write(null, { ctrl: true, name: "u" });
		rl.write(null, { ctrl: true, name: "k" });
		stream.write(`${marker}\r\n`);
		rl.prompt();
	}

	rl.on("SIGINT", () => cancelLine("^C"));
	// Without a listener, readline suspends the process shared by all servers.
	rl.on("SIGTSTP", () => cancelLine("^Z"));
	return rl;
}
