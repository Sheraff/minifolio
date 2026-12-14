import { createReadStream, createWriteStream, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const temporaryDirectories = new Set<string>()

/** Removes the private temporary directories still in use, e.g. when a signal stops the process. */
export function removeTemporaryDirectories() {
	for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true })
	temporaryDirectories.clear()
}

/** Runs `task` with a new directory only this user can read, under `$TMPDIR`, and removes it after. */
export async function withTemporaryDirectory<T>(task: (directory: string) => Promise<T> | T): Promise<T> {
	const directory = mkdtempSync(join(tmpdir(), 'minifolio-backup-'))
	temporaryDirectories.add(directory)
	try {
		return await task(directory)
	} finally {
		temporaryDirectories.delete(directory)
		rmSync(directory, { recursive: true, force: true })
	}
}

/** Writes `input` to a new file at `path` that only this user can read, and flushes it to disk. */
export async function saveStream(input: Readable, path: string) {
	await pipeline(input, createWriteStream(path, { flags: 'wx', mode: 0o600, flush: true }))
}

export async function copyFileTo(path: string, output: Writable) {
	await pipeline(createReadStream(path), output)
}
