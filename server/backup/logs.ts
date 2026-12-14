import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, type Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import * as v from 'valibot'
import { PUBLIC_LOG_HISTORY_FILE, persistedHistorySchema } from '../public-logs-history.ts'

const BLOCK = 512
const MAX_HISTORY_BYTES = 16 * 1024 * 1024

export type LogsReport = {
	files: number
	directories: number
}

export type VerifiedLogsReport = LogsReport & {
	/** Entries in the saved public log history, or null if the archive has none. */
	historyEntries: number | null
}

/**
 * Writes the folder the server saves its public log history to as a plain tar
 * archive, with paths relative to it. Only regular files and folders are
 * allowed: a link or any other kind of file stops the export.
 */
export async function exportLogs(directory: string, output: Writable) {
	const stats = await lstat(directory).catch(() => {
		throw new Error(`${directory} does not exist`)
	})
	if (!stats.isDirectory()) throw new Error(`${directory} is not a directory`)
	const report: LogsReport = { files: 0, directories: 0 }
	await pipeline(Readable.from(tarEntries(directory, '', report)), output)
	return report
}

async function* tarEntries(root: string, prefix: string, report: LogsReport): AsyncGenerator<Buffer> {
	const names = (await readdir(join(root, prefix))).sort()
	for (const name of names) {
		const relative = prefix ? `${prefix}/${name}` : name
		const path = join(root, relative)
		const stats = await lstat(path)
		if (stats.isDirectory()) {
			report.directories++
			yield tarHeader(`${relative}/`, '5', 0, 0o755, stats.mtime)
			yield* tarEntries(root, relative, report)
		} else if (stats.isFile()) {
			report.files++
			yield* tarFile(path, relative)
		} else {
			throw new Error(`${path} is not a regular file or directory`)
		}
	}
	if (!prefix) yield Buffer.alloc(BLOCK * 2)
}

async function* tarFile(path: string, name: string): AsyncGenerator<Buffer> {
	// O_NOFOLLOW: a file replaced by a link since it was listed is refused.
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
	try {
		const stats = await file.stat()
		if (!stats.isFile()) throw new Error(`${path} is not a regular file`)
		yield tarHeader(name, '0', stats.size, 0o644, stats.mtime)
		let remaining = stats.size
		while (remaining > 0) {
			const { buffer, bytesRead } = await file.read({ buffer: Buffer.alloc(Math.min(remaining, 64 * 1024)) })
			if (bytesRead === 0) throw new Error(`${path} shrank while it was read`)
			remaining -= bytesRead
			yield buffer.subarray(0, bytesRead)
		}
		if ((await file.read({ buffer: Buffer.alloc(1) })).bytesRead !== 0) {
			throw new Error(`${path} grew while it was read`)
		}
		const padding = (BLOCK - (stats.size % BLOCK)) % BLOCK
		if (padding) yield Buffer.alloc(padding)
	} finally {
		await file.close()
	}
}

function tarHeader(path: string, type: '0' | '5', size: number, mode: number, mtime: Date) {
	const header = Buffer.alloc(BLOCK)
	let name = path
	let prefix = ''
	if (Buffer.byteLength(name) > 100) {
		const cut = path.lastIndexOf('/', path.length - 2)
		prefix = path.slice(0, cut)
		name = path.slice(cut + 1)
		if (cut < 0 || Buffer.byteLength(name) > 100 || Buffer.byteLength(prefix) > 155) {
			throw new Error(`${path}: path too long for a tar archive`)
		}
	}
	header.write(name, 0, 100)
	writeOctal(header, 100, 8, mode)
	writeOctal(header, 108, 8, 0)
	writeOctal(header, 116, 8, 0)
	writeOctal(header, 124, 12, size)
	writeOctal(header, 136, 12, Math.floor(mtime.getTime() / 1000))
	header.write(type, 156)
	header.write('ustar\u000000', 257)
	header.write(prefix, 345, 155)
	header.fill(' ', 148, 156)
	writeOctal(header, 148, 8, checksum(header))
	return header
}

function writeOctal(buffer: Buffer, offset: number, length: number, value: number) {
	const digits = value.toString(8)
	if (digits.length > length - 1) throw new Error('value too large for a tar header')
	buffer.write(digits.padStart(length - 1, '0') + '\0', offset, length, 'latin1')
}

function checksum(header: Buffer) {
	let sum = 0
	for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : header[i]!
	return sum
}

/**
 * Reads a logs archive from `input` without writing anything: every entry
 * must be a regular file or folder at a relative path inside the archive, and
 * a saved public log history must be one the server can load.
 */
export async function verifyLogs(input: AsyncIterable<Buffer | string>): Promise<VerifiedLogsReport> {
	const reader = new BlockReader(input)
	const report: VerifiedLogsReport = { files: 0, directories: 0, historyEntries: null }
	const seen = new Set<string>()

	while (true) {
		const header = await reader.read(BLOCK)
		if (!header) throw new Error('truncated archive: no end-of-archive marker')
		if (header.every((byte) => byte === 0)) {
			const second = await reader.read(BLOCK)
			if (!second || !second.every((byte) => byte === 0)) throw new Error('truncated archive: incomplete end-of-archive marker')
			// Tools pad archives to a record size; anything else after the end is refused.
			for (let rest = await reader.read(BLOCK); rest; rest = await reader.read(BLOCK)) {
				if (!rest.every((byte) => byte === 0)) throw new Error('data after the end of the archive')
			}
			return report
		}

		if (header.toString('latin1', 257, 262) !== 'ustar') throw new Error('not a ustar archive')
		if (readOctal(header, 148, 8) !== checksum(header)) throw new Error('corrupted archive: header checksum mismatch')
		const name = entryName(header)
		const type = header.toString('latin1', 156, 157)
		const size = readOctal(header, 124, 12)
		if (seen.has(name)) throw new Error(`${name}: duplicate entry`)
		seen.add(name)

		if (type === '5') {
			if (size !== 0) throw new Error(`${name}: directory with content`)
			if (name !== '.') report.directories++
			continue
		}
		if ((type !== '0' && type !== '\0') || name === '.') throw new Error(`${name}: not a regular file or directory`)
		report.files++

		const padded = Math.ceil(size / BLOCK) * BLOCK
		if (name === PUBLIC_LOG_HISTORY_FILE) {
			if (size > MAX_HISTORY_BYTES) throw new Error(`${name}: too large`)
			const content = await reader.read(padded)
			if (!content) throw new Error(`truncated archive: ${name} is incomplete`)
			const history = v.safeParse(persistedHistorySchema, content.toString('utf8', 0, size))
			if (!history.success) throw new Error(`${name}: not a public log history this server can load`)
			report.historyEntries = history.output.entries.length
		} else if (!(await reader.skip(padded))) {
			throw new Error(`truncated archive: ${name} is incomplete`)
		}
	}
}

function entryName(header: Buffer) {
	const field = (offset: number, length: number) => {
		const raw = header.subarray(offset, offset + length)
		const end = raw.indexOf(0)
		return raw.toString('utf8', 0, end === -1 ? length : end)
	}
	const prefix = field(345, 155)
	const raw = prefix ? `${prefix}/${field(0, 100)}` : field(0, 100)
	const parts = raw.split('/').filter((part) => part !== '' && part !== '.')
	if (raw === '' || raw.startsWith('/') || raw.includes('\\') || parts.includes('..')) {
		throw new Error(`${JSON.stringify(raw)}: path outside the archive`)
	}
	return parts.length ? parts.join('/') : '.'
}

function readOctal(buffer: Buffer, offset: number, length: number) {
	const text = buffer.toString('latin1', offset, offset + length).replace(/[\0 ]+$/, '').trim()
	if (!/^[0-7]+$/.test(text)) throw new Error('corrupted archive: invalid number in a header')
	return Number.parseInt(text, 8)
}

/** Reads exact byte counts from a stream, holding at most one chunk and the bytes asked for. */
class BlockReader {
	#chunks: AsyncIterator<Buffer | string>
	#buffer = Buffer.alloc(0)

	constructor(input: AsyncIterable<Buffer | string>) {
		this.#chunks = input[Symbol.asyncIterator]()
	}

	async #fill(length: number) {
		while (this.#buffer.length < length) {
			const next = await this.#chunks.next()
			if (next.done) return false
			this.#buffer = Buffer.concat([this.#buffer, Buffer.from(next.value)])
		}
		return true
	}

	/** The next `length` bytes, or null if the stream ends first. */
	async read(length: number) {
		if (!(await this.#fill(length))) {
			if (this.#buffer.length === 0) return null
			throw new Error('truncated archive')
		}
		const result = this.#buffer.subarray(0, length)
		this.#buffer = this.#buffer.subarray(length)
		return result
	}

	/** Drops the next `length` bytes, false if the stream ends first. */
	async skip(length: number) {
		while (length > 0) {
			if (this.#buffer.length === 0) {
				const next = await this.#chunks.next()
				if (next.done) return false
				this.#buffer = Buffer.from(next.value)
			}
			const dropped = Math.min(length, this.#buffer.length)
			this.#buffer = this.#buffer.subarray(dropped)
			length -= dropped
		}
		return true
	}
}
