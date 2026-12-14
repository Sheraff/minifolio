/**
 * Backups of the app's state, one stream per artifact. Bytes go to stdout or
 * come from stdin; reports and errors go to stderr; any failure exits 1.
 *
 *   node dist/server/backup.js export-db [--database PATH] > production.sqlite
 *   node dist/server/backup.js verify-db < production.sqlite
 *   node dist/server/backup.js restore-db [--database PATH] < production.sqlite
 *   node dist/server/backup.js export-logs [--logs DIR] > logs.tar
 *   node dist/server/backup.js verify-logs < logs.tar
 *
 * The database defaults to the server's (MINIFOLIO_DATABASE_PATH), the logs
 * folder to `logs` in the working directory, as for the server.
 */
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { defaultDatabasePath } from '../database/index.ts'
import { exportDatabase, restoreDatabase, verifyDatabase, type DatabaseReport } from './database.ts'
import { removeTemporaryDirectories } from './files.ts'
import { exportLogs, verifyLogs, type LogsReport, type VerifiedLogsReport } from './logs.ts'

// Two levels up both from server/backup/cli.ts and from the built dist/server/backup.js.
const migrationsFolder = resolve(dirname(fileURLToPath(import.meta.url)), '../../drizzle')

const usage = `usage: backup <command> [options]

  export-db [--database PATH]   write a standalone copy of the database to stdout
  verify-db                     verify a database export read from stdin
  restore-db [--database PATH]  verify a database export from stdin and create
                                the database from it; it must not exist yet
  export-logs [--logs DIR]      write the saved logs folder as a tar to stdout
  verify-logs                   verify a logs archive read from stdin`

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
	process.once(signal, () => {
		removeTemporaryDirectories()
		process.stderr.write(`minifolio-backup: stopped by ${signal}\n`)
		process.exit(1)
	})
}

try {
	await main()
} catch (error) {
	removeTemporaryDirectories()
	process.stderr.write(`minifolio-backup: ${error instanceof Error ? error.message : String(error)}\n`)
	process.exitCode = 1
}

async function main() {
	const { positionals, values } = parseArgs({
		allowPositionals: true,
		options: {
			database: { type: 'string' },
			logs: { type: 'string' },
			help: { type: 'boolean', short: 'h' },
		},
	})
	const [command, ...extra] = positionals
	if (values.help) {
		process.stderr.write(`${usage}\n`)
		return
	}
	if (!command || extra.length > 0) throw new Error(`expected one command\n${usage}`)
	const allowed: Record<string, string[]> = {
		'export-db': ['database'],
		'restore-db': ['database'],
		'export-logs': ['logs'],
		'verify-db': [],
		'verify-logs': [],
	}
	const options = Object.hasOwn(allowed, command) ? allowed[command] : undefined
	if (!options) throw new Error(`unknown command ${command}\n${usage}`)
	for (const option of Object.keys(values)) {
		if (!options.includes(option)) throw new Error(`${command} does not take --${option}`)
	}
	const databasePath = resolve(values.database ?? defaultDatabasePath(false))

	if (command.startsWith('export') && process.stdout.isTTY) {
		throw new Error('refusing to write an archive to a terminal, redirect stdout to a file')
	}
	if (!command.startsWith('export') && process.stdin.isTTY) {
		throw new Error('expected the archive on stdin')
	}

	switch (command) {
		case 'export-db':
			return reportDatabase('exported', await exportDatabase(databasePath, migrationsFolder, process.stdout))
		case 'verify-db':
			return reportDatabase('verified', await verifyDatabase(process.stdin, migrationsFolder))
		case 'restore-db':
			return reportDatabase(`restored ${databasePath}`, await restoreDatabase(process.stdin, databasePath, migrationsFolder))
		case 'export-logs':
			return reportLogs('exported', await exportLogs(resolve(values.logs ?? 'logs'), process.stdout))
		case 'verify-logs':
			return reportLogs('verified', await verifyLogs(process.stdin))
	}
}

function reportDatabase(action: string, report: DatabaseReport) {
	process.stderr.write(
		`minifolio-backup: ${action} database: ${report.migrations} migrations, `
		+ `${report.snapshots} snapshots, ${report.windows} windows`
		+ (report.stalePayloads ? `, ${report.stalePayloads} stale payloads the server will refetch` : '')
		+ '\n',
	)
}

function reportLogs(action: string, report: LogsReport | VerifiedLogsReport) {
	let history = ''
	if ('historyEntries' in report) {
		history = report.historyEntries === null
			? ', no saved public log history'
			: `, ${report.historyEntries} saved public log entries`
	}
	process.stderr.write(`minifolio-backup: ${action} logs: ${report.files} files, ${report.directories} directories${history}\n`)
}
