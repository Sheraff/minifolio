import { EventEmitter } from 'node:events'
import { afterEach, expect, test, vi } from 'vitest'
import { expectServer, healthStatus, listen, resetHealth } from './health.ts'

class FakeServer extends EventEmitter {
	listen = vi.fn()
}

afterEach(() => resetHealth())

test('is not ok until every expected server listens', () => {
	expectServer('web')
	expectServer('ssh')
	const web = new FakeServer()
	listen('web', web, 3000, () => {})
	web.emit('listening')
	expect(healthStatus()).toEqual({ ok: false, servers: { web: true, ssh: false } })

	const ssh = new FakeServer()
	listen('ssh', ssh, 2222, () => {})
	expect(ssh.listen).toHaveBeenCalledWith(2222)
	ssh.emit('listening')
	expect(healthStatus()).toEqual({ ok: true, servers: { web: true, ssh: true } })

	ssh.emit('close')
	expect(healthStatus().ok).toBe(false)
})

test('an error before listening is fatal, one after is not', () => {
	const onFatal = vi.fn()
	const server = new FakeServer()
	listen('git', server, 9418, onFatal)
	const taken = new Error('listen EADDRINUSE')
	server.emit('error', taken)
	expect(onFatal).toHaveBeenCalledWith(taken)

	const later = new FakeServer()
	const onLaterFatal = vi.fn()
	listen('finger', later, 7979, onLaterFatal)
	later.emit('listening')
	later.emit('error', new Error('after'))
	expect(onLaterFatal).not.toHaveBeenCalled()
})
