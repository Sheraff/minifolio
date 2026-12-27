import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ssh from 'ssh2'
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest'
import { createFingerServer } from './finger.ts'
import { createSshServer } from './ssh.ts'
import { ShutdownScope } from './utils/shutdown.ts'
import { guardSocket, limitConnections } from './utils/sockets.ts'

// The sockets are real. Only the timers are fake, and `Date` with them.
beforeEach(() => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
	vi.spyOn(console, 'log').mockImplementation(() => {})
	vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
})

async function start(server: Server) {
	const sockets = new Set<Socket>()
	server.on('connection', (socket) => {
		sockets.add(socket)
		socket.once('close', () => sockets.delete(socket))
	})
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
	onTestFinished(() => {
		for (const socket of sockets) socket.destroy()
		server.close()
	})
	return { server, sockets, port: (server.address() as AddressInfo).port }
}

const startSsh = () => start(createSshServer(true, new ShutdownScope('test')))

/** A peer that sends `hello`, then nothing, and never closes its side. */
async function deadPeer(port: number, hello = '') {
	const socket = connect({ port, host: '127.0.0.1', allowHalfOpen: true })
	onTestFinished(() => void socket.destroy())
	const peer = { socket, received: '', closed: false }
	socket.on('error', () => {})
	socket.on('data', (chunk) => { peer.received += chunk })
	socket.on('close', () => { peer.closed = true })
	await new Promise<void>((resolve) => socket.once('connect', resolve))
	if (hello) socket.write(hello)
	return peer
}

/** Whether a new connection gets the SSH banner, or is closed without a byte. */
async function getsBanner(port: number) {
	const { socket } = await deadPeer(port)
	const served = await new Promise<boolean>((resolve) => {
		socket.once('data', () => resolve(true))
		socket.once('close', () => resolve(false))
		socket.once('end', () => resolve(false))
	})
	socket.destroy()
	return served
}

function sshClient(port: number) {
	const client = new ssh.Client()
	onTestFinished(() => void client.destroy())
	client.on('error', () => {})
	const ready = new Promise<void>((resolve) => client.once('ready', resolve))
	client.connect({ port, host: '127.0.0.1', username: 'visitor' })
	return { client, ready }
}

const logged = (method: 'log' | 'warn') => vi.mocked(console[method]).mock.calls.map((args) => args.join(' '))

test.each([
	['sends nothing', ''],
	// Two of these wait for the handshake timeout, the others are refused at once.
	['sends its identification, then nothing', 'SSH-2.0-dead\r\n'],
	['does not speak SSH', `${'x'.repeat(9_000)}\r\n`],
])('ssh frees the slots of a peer that %s and never closes', async (_, hello) => {
	const { sockets, port } = await startSsh()
	for (let i = 0; i < 10; i++) await deadPeer(port, hello)
	await vi.waitFor(() => expect(sockets.size).toBe(10))
	expect(await getsBanner(port)).toBe(false)
	expect(logged('warn')).toContainEqual(expect.stringContaining('[ssh] all 10 connections in use'))

	// The handshake timeout, then the time to close.
	await vi.advanceTimersByTimeAsync(10_000)
	await vi.waitFor(() => expect([...sockets].every((s) => s.writableFinished || s.destroyed)).toBe(true))
	await vi.advanceTimersByTimeAsync(5_000)
	await vi.waitFor(() => expect(sockets.size).toBe(0))
	expect(await getsBanner(port)).toBe(true)
})

test('ssh disconnects an authenticated client that never opens a shell', async () => {
	const { sockets, port } = await startSsh()
	const { client, ready } = sshClient(port)
	await ready
	// Opens a session, whose only request is refused.
	await new Promise<void>((resolve) => client.subsys('nope', () => resolve()))
	expect(sockets.size).toBe(1)
	await vi.advanceTimersByTimeAsync(3_000)
	await vi.waitFor(() => expect(sockets.size).toBe(0))
})

test('ssh keeps a client while its shell is open, and disconnects it after', async () => {
	const { sockets, port } = await startSsh()
	const { client, ready } = sshClient(port)
	await ready
	const shell = await openShell(client)
	let output = ''
	const closed = new Promise<void>((resolve) => shell.once('close', resolve))
	shell.on('data', (chunk: Buffer) => { output += chunk })
	await vi.waitFor(() => expect(output).toContain('minifolio:~$'))

	await vi.advanceTimersByTimeAsync(60_000)
	shell.write('echo still here\r')
	await vi.waitFor(() => expect(output).toMatch(/\nstill here/))
	expect(sockets.size).toBe(1)

	// Idle: the shell is closed, and this client does not leave by itself.
	await vi.advanceTimersByTimeAsync(2 * 60_000)
	await closed
	expect(output).toContain('idle timeout')
	// The server's delay starts when it receives the client's side of that close,
	// so time passes while waiting. Far less of it than the maximum age.
	await vi.waitFor(async () => {
		await vi.advanceTimersByTimeAsync(500)
		expect(sockets.size).toBe(0)
	})
})

function openShell(client: ssh.Client) {
	return new Promise<ssh.ClientChannel>((resolve, reject) => {
		client.shell((error, stream) => error ? reject(error) : resolve(stream))
	})
}

test.each([
	['stops reading its output', false],
	['is gone, so that nothing more can be sent to it', true],
])('ssh disconnects a client that %s once its shell is idle', async (_, unreachable) => {
	const { sockets, port } = await startSsh()
	const { client, ready } = sshClient(port)
	await ready
	const shell = await openShell(client)
	// More than the 2 MiB that ssh2 sends before the client reads any of it.
	shell.pause()
	const [socket] = sockets
	const sent = socket.bytesWritten
	shell.write('for i in 1 2 3 4 5; do seq 1 99999; done\r')
	await vi.waitUntil(() => socket.bytesWritten - sent > 2 ** 21, { interval: 1 })
	// The end of a socket that still has data to send never finishes.
	if (unreachable) socket._final = () => {}

	// The idle timeout, the one without a shell, and the time to close.
	await vi.advanceTimersByTimeAsync(2 * 60_000 + 3_000)
	await vi.waitFor(() => expect(socket.writableEnded).toBe(true))
	await vi.advanceTimersByTimeAsync(5_000)
	await vi.waitFor(() => expect(sockets.size).toBe(0))
})

test('ssh keeps a client whose other shell is still in use', async () => {
	const { sockets, port } = await startSsh()
	const { client, ready } = sshClient(port)
	await ready
	const idle = await openShell(client)
	const used = await openShell(client)
	idle.resume()
	let output = ''
	used.on('data', (chunk: Buffer) => { output += chunk })
	const idleClosed = new Promise<void>((resolve) => idle.once('close', resolve))

	await vi.advanceTimersByTimeAsync(90_000)
	used.write('echo still here\r')
	await vi.waitFor(() => expect(output).toMatch(/\nstill here/))
	await vi.advanceTimersByTimeAsync(45_000)
	await idleClosed
	expect(sockets.size).toBe(1)
	output = ''
	used.write('echo and here\r')
	await vi.waitFor(() => expect(output).toMatch(/\nand here/))
})

test('git frees the slot of a peer that never closes after its request is served', async () => {
	// The served repository is found from the working directory, on import.
	const directory = mkdtempSync(join(tmpdir(), 'minifolio-test-'))
	onTestFinished(() => rmSync(directory, { recursive: true }))
	execFileSync('git', ['init', '--quiet', '--bare', join(directory, 'dist/minifolio.git')])
	vi.spyOn(process, 'cwd').mockReturnValue(directory)
	vi.resetModules()
	const { createGitServer } = await import('./git.ts')

	const { sockets, port } = await start(createGitServer(new ShutdownScope('test')))
	const request = 'git-upload-pack /\0host=localhost\0\0version=2\0'
	const length = (request.length + 4).toString(16).padStart(4, '0')
	const peer = await deadPeer(port, `${length}${request}0000`)
	await vi.waitFor(() => expect(peer.received).toContain('version 2'))
	await vi.waitFor(() => expect([...sockets].every((s) => s.writableFinished)).toBe(true))
	expect(sockets.size).toBe(1)
	await vi.advanceTimersByTimeAsync(5_000)
	await vi.waitFor(() => expect(sockets.size).toBe(0))
})

test('finger frees the slot of a peer that never closes', async () => {
	const { sockets, port } = await start(createFingerServer(new ShutdownScope('test')))
	await deadPeer(port)
	const answered = await deadPeer(port, 'flo\r\n')
	await vi.waitFor(() => expect(answered.received).toContain('hello'))
	expect(sockets.size).toBe(2)
	await vi.advanceTimersByTimeAsync(5_000)
	await vi.waitFor(() => expect(sockets.size).toBe(0))
})

test('a guarded socket is destroyed after we end it, or at its maximum age', async () => {
	const { sockets, port } = await start(createServer((socket) => {
		guardSocket(socket, 60_000)
		socket.once('data', () => socket.end('bye'))
	}))
	await deadPeer(port)
	const ended = await deadPeer(port, 'hi')
	await vi.waitFor(() => expect(ended.received).toBe('bye'))
	await vi.waitFor(() => expect([...sockets].some((s) => s.writableFinished)).toBe(true))
	expect(sockets.size).toBe(2)
	await vi.advanceTimersByTimeAsync(5_000)
	await vi.waitFor(() => expect(sockets.size).toBe(1))
	await vi.advanceTimersByTimeAsync(55_000)
	await vi.waitFor(() => expect(sockets.size).toBe(0))
})

test('refused connections are logged at most once a minute', async () => {
	const server = createServer()
	limitConnections(server, 'test', 1)
	const { port } = await start(server)
	await deadPeer(port)
	expect(await getsBanner(port)).toBe(false)
	expect(await getsBanner(port)).toBe(false)
	expect(logged('warn')).toHaveLength(1)
	await vi.advanceTimersByTimeAsync(60_000)
	expect(await getsBanner(port)).toBe(false)
	expect(logged('warn')).toHaveLength(2)
	expect(logged('warn')[1]).toContain('refused 2')
})
