import { execFileSync, spawnSync } from 'node:child_process'
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, type Writable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { createDatabase } from '../database/index.ts'
import { githubSnapshots, githubWindows } from '../database/schema.ts'
import type { GitHubContributionsResponse } from '../github/types.ts'
import { exportDatabase, restoreDatabase, verifyDatabase } from './database.ts'
import { exportLogs, verifyLogs } from './logs.ts'

const migrationsFolder = fileURLToPath(new URL('../../drizzle', import.meta.url))
const cli = fileURLToPath(new URL('./cli.ts', import.meta.url))
const contributions: GitHubContributionsResponse = {
	total: { lastYear: 3 },
	contributions: [{ date: '2026-07-17', count: 3, level: 1 }],
}

let directory: string
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), 'minifolio-backup-test-'))
})
afterEach(() => {
	rmSync(directory, { recursive: true, force: true })
})

/** A live database with committed rows still in the WAL and one transaction left open. */
function createLiveDatabase() {
	const path = join(directory, 'state', 'production.sqlite')
	const live = createDatabase(path, migrationsFolder)
	live.db.$client.exec('PRAGMA wal_autocheckpoint = 0')
	live.db.insert(githubSnapshots).values({
		resource: 'contributions',
		login: 'sheraff',
		payload: contributions,
		updatedAt: 1,
	}).run()
	live.db.insert(githubWindows).values({
		resource: 'repositories',
		login: 'sheraff',
		fromDate: '2026-01-01',
		toDate: '2026-06-30',
		state: 'split',
		payload: null,
		expiresAt: 2,
	}).run()
	const writer = new DatabaseSync(path)
	writer.exec('BEGIN IMMEDIATE')
	writer.exec(`INSERT INTO github_snapshots VALUES ('repositories', 'uncommitted', '{}', 3)`)
	return {
		path,
		close() {
			writer.exec('ROLLBACK')
			writer.close()
			live.close()
		},
	}
}

async function openOutput(file: string) {
	const output = createWriteStream(file)
	await once(output, 'open')
	return output
}

async function exportTo(databasePath: string, file: string) {
	const output = await openOutput(file)
	try {
		return await exportDatabase(databasePath, migrationsFolder, output)
	} finally {
		output.destroy()
	}
}

test('exports committed WAL data as a standalone file that restores into empty storage', async () => {
	const live = createLiveDatabase()
	const exported = join(directory, 'production.sqlite')
	try {
		expect(statSync(`${live.path}-wal`).size).toBeGreaterThan(0)
		const report = await exportTo(live.path, exported)
		expect(report).toEqual({ migrations: 1, snapshots: 1, windows: 1, stalePayloads: 0 })
	} finally {
		live.close()
	}

	const header = readFileSync(exported).subarray(0, 100)
	expect([header[18], header[19]]).toEqual([1, 1])
	expect(existsSync(`${exported}-wal`)).toBe(false)

	const restoredPath = join(directory, 'restored', 'production.sqlite')
	await restoreDatabase(createReadStream(exported), restoredPath, migrationsFolder)
	const restored = createDatabase(restoredPath, migrationsFolder)
	try {
		const snapshots = restored.db.select().from(githubSnapshots).all()
		expect(snapshots).toEqual([{ resource: 'contributions', login: 'sheraff', payload: contributions, updatedAt: 1 }])
		const window = restored.db.select().from(githubWindows).where(eq(githubWindows.resource, 'repositories')).get()
		expect(window?.state).toBe('split')
	} finally {
		restored.close()
	}
})

test('export fails closed and leaves the source alone', async () => {
	const missing = join(directory, 'missing.sqlite')
	await expect(exportTo(missing, join(directory, 'a'))).rejects.toThrow('does not exist')
	expect(existsSync(missing)).toBe(false)

	const text = join(directory, 'text.sqlite')
	writeFileSync(text, 'not a database'.repeat(20))
	await expect(exportTo(text, join(directory, 'b'))).rejects.toThrow('not an SQLite database')

	const other = join(directory, 'other.sqlite')
	const otherDatabase = new DatabaseSync(other)
	otherDatabase.exec('CREATE TABLE notes (body TEXT)')
	otherDatabase.close()
	await expect(exportTo(other, join(directory, 'c'))).rejects.toThrow('not a minifolio database')
	const after = new DatabaseSync(other, { readOnly: true })
	expect(after.prepare(`SELECT name FROM sqlite_schema`).all().map((row) => row.name)).toEqual(['notes'])
	after.close()
})

test('verify rejects truncated, corrupted, WAL-mode and foreign databases', async () => {
	const live = createLiveDatabase()
	const exported = join(directory, 'production.sqlite')
	try {
		await exportTo(live.path, exported)
	} finally {
		live.close()
	}
	const bytes = readFileSync(exported)
	const verify = (data: Buffer) => verifyDatabase(Readable.from([data]), migrationsFolder)

	await expect(verify(bytes)).resolves.toMatchObject({ snapshots: 1 })
	await expect(verify(Buffer.alloc(0))).rejects.toThrow('is empty')
	await expect(verify(bytes.subarray(0, bytes.length - 100))).rejects.toThrow('truncated')
	await expect(verify(bytes.subarray(0, 4096))).rejects.toThrow()

	const corrupted = Buffer.from(bytes)
	const pageSize = corrupted.readUInt16BE(16)
	for (let page = 1; page * pageSize < corrupted.length; page++) corrupted.fill(0xa5, page * pageSize + 8, page * pageSize + 64)
	await expect(verify(corrupted)).rejects.toThrow()

	const wal = Buffer.from(bytes)
	wal[18] = 2
	wal[19] = 2
	await expect(verify(wal)).rejects.toThrow('WAL mode')

	const otherPath = join(directory, 'other.sqlite')
	const other = new DatabaseSync(otherPath)
	other.exec('CREATE TABLE notes (body TEXT)')
	other.close()
	await expect(verify(readFileSync(otherPath))).rejects.toThrow('not a minifolio database')

	const future = join(directory, 'future.sqlite')
	writeFileSync(future, bytes)
	const futureDatabase = new DatabaseSync(future)
	futureDatabase.exec(`INSERT INTO __drizzle_migrations (hash, created_at, name) VALUES ('unknown', 9999999999999, 'future')`)
	futureDatabase.close()
	await expect(verify(readFileSync(future))).rejects.toThrow('does not know')
})

test('verify reports payloads the app would refetch without failing', async () => {
	const live = createLiveDatabase()
	live.close()
	const database = new DatabaseSync(live.path)
	database.exec(`UPDATE github_snapshots SET payload = '{"old":"shape"}'`)
	database.close()
	const exported = join(directory, 'production.sqlite')
	await expect(exportTo(live.path, exported)).resolves.toMatchObject({ stalePayloads: 1 })
})

test('a failed restore preserves temporary files from earlier attempts', async () => {
	const target = join(directory, 'production.sqlite')
	const leftover = `${target}.restore-${process.pid}.tmp`
	writeFileSync(leftover, 'previous attempt')
	await expect(restoreDatabase(Readable.from(['invalid']), target, migrationsFolder)).rejects.toThrow()
	expect(readFileSync(leftover, 'utf8')).toBe('previous attempt')
	expect(existsSync(target)).toBe(false)
})

test('restore refuses existing storage and leaves nothing behind on a bad input', async () => {
	const target = join(directory, 'state', 'production.sqlite')
	mkdirSync(join(directory, 'state'))
	writeFileSync(target, 'existing')
	await expect(restoreDatabase(Readable.from([Buffer.from('x')]), target, migrationsFolder)).rejects.toThrow('already exists')
	expect(readFileSync(target, 'utf8')).toBe('existing')

	const empty = join(directory, 'empty', 'production.sqlite')
	await expect(restoreDatabase(Readable.from([Buffer.from('garbage'.repeat(100))]), empty, migrationsFolder)).rejects.toThrow()
	expect(execFileSync('ls', ['-A', join(directory, 'empty')], { encoding: 'utf8' })).toBe('')
})

async function collect(write: (output: Writable) => Promise<unknown>) {
	const file = join(directory, `archive-${Math.random()}.tar`)
	const output = await openOutput(file)
	try {
		await write(output)
	} finally {
		output.destroy()
	}
	return readFileSync(file)
}

function writeHistory(logs: string, entries: string[]) {
	writeFileSync(join(logs, 'public-logs.json'), JSON.stringify({ version: 2, firstId: 7, entries }))
}

test('exports the logs folder as a tar that verifies and matches system tar', async () => {
	const logs = join(directory, 'logs')
	mkdirSync(join(logs, 'nested'), { recursive: true })
	writeHistory(logs, ['--init--', '[root] http server started'])
	writeFileSync(join(logs, 'nested', 'other.txt'), 'x'.repeat(1000))

	const archive = await collect((output) => exportLogs(logs, output))
	expect(await verifyLogs(Readable.from([archive]))).toEqual({ files: 2, directories: 1, historyEntries: 2 })

	const listed = execFileSync('tar', ['-tvf', '-'], { input: archive, encoding: 'utf8' })
	expect(listed).toMatch(/nested\/other\.txt/)
	const extracted = join(directory, 'extracted')
	mkdirSync(extracted)
	execFileSync('tar', ['-xf', '-', '-C', extracted], { input: archive })
	expect(readFileSync(join(extracted, 'nested', 'other.txt'), 'utf8')).toBe('x'.repeat(1000))

	// An archive made by `tar -C logs -cf - .`, as current exports are.
	const systemArchive = execFileSync('tar', ['-C', logs, '-cf', '-', '.'])
	expect(await verifyLogs(Readable.from([systemArchive]))).toEqual({ files: 2, directories: 1, historyEntries: 2 })

	const emptyLogs = join(directory, 'empty-logs')
	mkdirSync(emptyLogs)
	const empty = await collect((output) => exportLogs(emptyLogs, output))
	expect(await verifyLogs(Readable.from([empty]))).toEqual({ files: 0, directories: 0, historyEntries: null })
})

test('logs export refuses links and missing folders', async () => {
	await expect(collect((output) => exportLogs(join(directory, 'missing'), output))).rejects.toThrow('does not exist')
	const logs = join(directory, 'logs')
	mkdirSync(logs)
	symlinkSync('/etc/passwd', join(logs, 'public-logs.json'))
	await expect(collect((output) => exportLogs(logs, output))).rejects.toThrow('not a regular file')
})

function tarEntry(name: string, content = '', type = '0') {
	const header = Buffer.alloc(512)
	header.write(name, 0, 100)
	header.write('0000644\0', 100)
	header.write('0000000\0', 108)
	header.write('0000000\0', 116)
	header.write(content.length.toString(8).padStart(11, '0') + '\0', 124)
	header.write('00000000000\0', 136)
	header.write(type, 156)
	header.write('ustar\u000000', 257)
	header.fill(' ', 148, 156)
	let sum = 0
	for (const byte of header) sum += byte
	header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
	const body = Buffer.alloc(Math.ceil(content.length / 512) * 512)
	body.write(content)
	return Buffer.concat([header, body])
}

test('logs verification rejects unsafe, broken or foreign archives', async () => {
	const end = Buffer.alloc(1024)
	const history = JSON.stringify({ version: 2, firstId: 0, entries: ['a'] })
	const verify = (...parts: Buffer[]) => verifyLogs(Readable.from([Buffer.concat(parts)]))

	await expect(verify(tarEntry('public-logs.json', history), end)).resolves.toEqual({ files: 1, directories: 0, historyEntries: 1 })
	await expect(verify(tarEntry('../escape', 'x'), end)).rejects.toThrow('outside the archive')
	await expect(verify(tarEntry('/etc/passwd', 'x'), end)).rejects.toThrow('outside the archive')
	await expect(verify(tarEntry('link', '', '2'), end)).rejects.toThrow('not a regular file')
	await expect(verify(tarEntry('dup'), tarEntry('dup'), end)).rejects.toThrow('duplicate')
	await expect(verify(tarEntry('public-logs.json', '{"version":1}'), end)).rejects.toThrow('can load')
	await expect(verify(tarEntry('public-logs.json', history))).rejects.toThrow('truncated')
	await expect(verify(tarEntry('public-logs.json', history).subarray(0, 600))).rejects.toThrow('truncated')
	await expect(verify(tarEntry('file', 'x'), end, Buffer.from('trailing'.repeat(64)))).rejects.toThrow('after the end')
	const corrupted = tarEntry('file', 'x')
	corrupted[0] = 'g'.charCodeAt(0)
	await expect(verify(corrupted, end)).rejects.toThrow('checksum')
	await expect(verify(Buffer.from('not a tar'.repeat(100)))).rejects.toThrow()
	await expect(verify(Buffer.alloc(0))).rejects.toThrow('truncated')
})

function run(args: string[], input?: Buffer) {
	return spawnSync(process.execPath, [cli, ...args], {
		input,
		env: { ...process.env, TMPDIR: directory, MINIFOLIO_DATABASE_PATH: join(directory, 'state', 'production.sqlite') },
		cwd: directory,
	})
}

test('the command streams bytes on stdout, reports on stderr and fails with exit code 1', () => {
	const live = createLiveDatabase()
	let exported: ReturnType<typeof run>
	try {
		exported = run(['export-db'])
	} finally {
		live.close()
	}
	expect(exported.status).toBe(0)
	expect(exported.stdout.subarray(0, 16).toString('latin1')).toBe('SQLite format 3\0')
	expect(exported.stderr.toString()).toMatch(/exported database: 1 migrations, 1 snapshots, 1 windows/)

	const verified = run(['verify-db'], exported.stdout)
	expect(verified.status).toBe(0)
	expect(verified.stdout.length).toBe(0)

	const bad = run(['verify-db'], exported.stdout.subarray(0, 1000))
	expect(bad.status).toBe(1)
	expect(bad.stderr.toString()).toMatch(/^minifolio-backup: /)

	const missing = run(['export-db', '--database', join(directory, 'missing.sqlite')])
	expect(missing.status).toBe(1)
	expect(missing.stdout.length).toBe(0)

	mkdirSync(join(directory, 'logs'))
	writeHistory(join(directory, 'logs'), ['--init--'])
	const logs = run(['export-logs'])
	expect(logs.status).toBe(0)
	expect(logs.stderr.toString()).toBe('minifolio-backup: exported logs: 1 files, 0 directories\n')
	const verifiedLogs = run(['verify-logs'], logs.stdout)
	expect(verifiedLogs.status).toBe(0)
	expect(verifiedLogs.stderr.toString()).toMatch(/1 saved public log entries/)

	expect(run(['verify-db', '--logs', 'x'], exported.stdout).status).toBe(1)
	for (const command of ['unknown', 'constructor', 'toString', '__proto__']) {
		const invalid = run([command])
		expect(invalid.status).toBe(1)
		expect(invalid.stderr.toString()).toContain('unknown command')
	}
	// Every temporary directory was removed.
	expect(execFileSync('ls', ['-A', directory], { encoding: 'utf8' }).split('\n').filter((name) => name.startsWith('minifolio-backup-'))).toEqual([])
})
