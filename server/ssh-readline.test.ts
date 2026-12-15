import { Duplex } from 'node:stream'
import { stripVTControlCharacters } from 'node:util'
import { expect, onTestFinished, test, vi } from 'vitest'
import { createSshReadline } from './ssh-readline.ts'

function shell() {
	let output = ''
	const stream = new Duplex({
		read() {},
		write(chunk, _encoding, done) {
			output += chunk
			done()
		},
	})
	const rl = createSshReadline(stream, '$ ', (line, done) => done(null, [[], line]))
	const lines: string[] = []
	rl.on('line', line => lines.push(line))
	onTestFinished(() => {
		rl.close()
		stream.destroy()
	})
	return { rl, lines, output: () => stripVTControlCharacters(output) }
}

test.skipIf(process.platform === 'win32').each([
	['SIGTSTP', 'z', '^Z'],
	['SIGINT', 'c', '^C'],
] as const)('%s cancels only the current SSH input and leaves the shell usable', (signal, key, marker) => {
	// TERM=dumb disables readline's key bindings, even with terminal: true.
	vi.stubEnv('TERM', 'xterm')
	onTestFinished(() => { vi.unstubAllEnvs() })
	const active = shell()
	const other = shell()
	other.rl.write('unrelated')

	for (let i = 0; i < 2; i++) {
		active.rl.write('unfinished')
		active.rl.write(null, { name: 'left' })
		// Never let a missing listener suspend the test runner.
		expect(active.rl.listenerCount(signal)).toBeGreaterThan(0)
		active.rl.write(null, { ctrl: true, name: key })
		expect(active.rl.line).toBe('')
		expect(active.output().endsWith(`${marker}\r\n$ `)).toBe(true)
	}

	active.rl.write('help')
	active.rl.write(null, { name: 'return' })
	expect(active.lines).toEqual(['help'])
	expect(other.rl.line).toBe('unrelated')
	expect(other.output()).not.toContain(marker)
})
