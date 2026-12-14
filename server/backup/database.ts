import { closeSync, copyFileSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync, fsyncSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Readable, Writable } from 'node:stream'
import * as v from 'valibot'
import { createDatabase } from '../database/index.ts'
import {
	contributionDaysSchema,
	contributionsResponseSchema,
	repositoriesResponseSchema,
	repositoryWindowSchema,
} from '../github/types.ts'
import { copyFileTo, saveStream, withTemporaryDirectory } from './files.ts'

const SQLITE_MAGIC = 'SQLite format 3\0'
const APP_TABLES = ['__drizzle_migrations', 'github_snapshots', 'github_windows']

export type DatabaseReport = {
	migrations: number
	snapshots: number
	windows: number
	/** Rows whose JSON no longer matches the app's types: the app ignores them and fetches again. */
	stalePayloads: number
}

/**
 * Writes a standalone copy of the live database to `output`: one SQLite file
 * in rollback-journal mode, holding every committed transaction, including
 * those still in the WAL. The source is only read; nothing is migrated.
 */
export async function exportDatabase(databasePath: string, migrationsFolder: string, output: Writable) {
	assertRegularFile(databasePath)
	assertSqliteHeader(databasePath)

	return withTemporaryDirectory(async (directory) => {
		const copy = join(directory, 'snapshot.sqlite')
		const source = new DatabaseSync(databasePath, { readOnly: true, timeout: 5000 })
		try {
			source.prepare('VACUUM INTO ?').run(copy)
		} finally {
			source.close()
		}

		const snapshot = new DatabaseSync(copy)
		try {
			snapshot.exec('PRAGMA journal_mode = DELETE')
		} finally {
			snapshot.close()
		}

		const report = verifyDatabaseFile(copy, migrationsFolder, directory)
		await copyFileTo(copy, output)
		return report
	})
}

/** Saves a database export read from `input` to a private file and verifies it. */
export async function verifyDatabase(input: Readable, migrationsFolder: string) {
	return withTemporaryDirectory(async (directory) => {
		const copy = join(directory, 'backup.sqlite')
		await saveStream(input, copy)
		return verifyDatabaseFile(copy, migrationsFolder, directory)
	})
}

/**
 * Verifies a database export from `input` and only then puts it at
 * `databasePath`, which must not exist yet. Run it while the app is stopped.
 */
export async function restoreDatabase(input: Readable, databasePath: string, migrationsFolder: string) {
	for (const suffix of ['', '-wal', '-shm', '-journal']) {
		if (existsSync(databasePath + suffix)) {
			throw new Error(`${databasePath + suffix} already exists, restore only into empty storage`)
		}
	}

	mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 })
	// Stage on the destination filesystem so linkSync can publish the verified file.
	// Each attempt owns its directory, even if a previous restore was interrupted.
	const report = await withTemporaryDirectory(async (directory) => {
		const incoming = join(directory, 'incoming.sqlite')
		await saveStream(input, incoming)
		const result = verifyDatabaseFile(incoming, migrationsFolder, directory)
		// A link fails if another process created the destination during verification.
		linkSync(incoming, databasePath)
		return result
	}, dirname(databasePath))
	syncPath(dirname(databasePath))
	return report
}

/**
 * Checks that `path` is a complete, standalone SQLite file that this version
 * of the app can open: its own tables, migrations it knows, and rows it can
 * read. `scratch` is a private directory for a migrated copy.
 */
export function verifyDatabaseFile(path: string, migrationsFolder: string, scratch: string): DatabaseReport {
	assertRegularFile(path)
	const header = assertSqliteHeader(path)
	if (header.readUInt8(18) !== 1 || header.readUInt8(19) !== 1) {
		throw new Error('not a standalone database: it is in WAL mode, a -wal file would be needed')
	}
	const rawPageSize = header.readUInt16BE(16)
	const pageSize = rawPageSize === 1 ? 65536 : rawPageSize
	const size = statSize(path)
	const pageCount = header.readUInt32BE(28)
	if (size % pageSize !== 0 || (header.readUInt32BE(24) === header.readUInt32BE(92) && size !== pageCount * pageSize)) {
		throw new Error(`truncated database: ${size} bytes for ${pageCount} pages of ${pageSize}`)
	}

	const database = new DatabaseSync(path, { readOnly: true })
	try {
		const integrity = database.prepare('PRAGMA integrity_check').all().map((row) => row.integrity_check)
		if (integrity.length !== 1 || integrity[0] !== 'ok') {
			throw new Error(`integrity check failed: ${integrity.slice(0, 5).join('; ')}`)
		}
		if (database.prepare('PRAGMA foreign_key_check').all().length > 0) {
			throw new Error('foreign key check failed')
		}
		const tables = new Set(database.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table'`).all().map((row) => row.name))
		const missing = APP_TABLES.filter((table) => !tables.has(table))
		if (missing.length > 0) {
			throw new Error(`not a minifolio database: missing ${missing.join(', ')}`)
		}
	} finally {
		database.close()
	}

	// Open a copy the way the server does, so its pending migrations run, and
	// compare the result with a database made from this image's migrations.
	const migrated = join(scratch, 'migrated.sqlite')
	copyFileSync(path, migrated)
	const reference = createDatabase(':memory:', migrationsFolder)
	const restored = createDatabase(migrated, migrationsFolder)
	try {
		const expected = schemaOf(reference.db.$client)
		const actual = schemaOf(restored.db.$client)
		if (actual !== expected) {
			throw new Error('schema differs from what this version of minifolio creates')
		}
		const client = restored.db.$client
		const known = new Set(reference.db.$client.prepare('SELECT hash FROM __drizzle_migrations').all().map((row) => row.hash))
		const applied = client.prepare('SELECT hash FROM __drizzle_migrations').all()
		if (applied.some((row) => !known.has(row.hash))) {
			throw new Error('database has migrations this version of minifolio does not know')
		}

		let stalePayloads = 0
		let snapshots = 0
		for (const row of client.prepare('SELECT resource, payload FROM github_snapshots').iterate()) {
			snapshots++
			const schema = row.resource === 'contributions' ? contributionsResponseSchema : repositoriesResponseSchema
			if (!v.is(schema, parseJson(row.payload, 'github_snapshots'))) stalePayloads++
		}
		let windows = 0
		for (const row of client.prepare('SELECT resource, payload FROM github_windows').iterate()) {
			windows++
			if (row.payload === null) continue
			const schema = row.resource === 'contributions' ? contributionDaysSchema : repositoryWindowSchema
			if (!v.is(schema, parseJson(row.payload, 'github_windows'))) stalePayloads++
		}

		return { migrations: applied.length, snapshots, windows, stalePayloads }
	} finally {
		restored.close()
		reference.close()
	}
}

function schemaOf(database: DatabaseSync) {
	return JSON.stringify(database.prepare(
		`SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name`,
	).all())
}

function parseJson(value: unknown, table: string) {
	if (typeof value !== 'string') throw new Error(`${table}: payload is not text`)
	try {
		return JSON.parse(value) as unknown
	} catch {
		throw new Error(`${table}: payload is not valid JSON`)
	}
}

function assertRegularFile(path: string) {
	let stats
	try {
		stats = lstatSync(path)
	} catch {
		throw new Error(`${path} does not exist`)
	}
	if (!stats.isFile()) throw new Error(`${path} is not a regular file`)
	if (stats.size === 0) throw new Error(`${path} is empty`)
}

function assertSqliteHeader(path: string) {
	const header = Buffer.alloc(100)
	const fd = openSync(path, 'r')
	try {
		if (readSync(fd, header, 0, 100, 0) !== 100 || header.toString('latin1', 0, 16) !== SQLITE_MAGIC) {
			throw new Error(`${path} is not an SQLite database`)
		}
	} finally {
		closeSync(fd)
	}
	return header
}

function statSize(path: string) {
	const fd = openSync(path, 'r')
	try {
		return fstatSync(fd).size
	} finally {
		closeSync(fd)
	}
}

function syncPath(path: string) {
	const fd = openSync(path, 'r')
	try {
		fsyncSync(fd)
	} finally {
		closeSync(fd)
	}
}
