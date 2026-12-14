import { createServer, type Server } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { afterEach, expect, test, vi } from 'vitest'
import {
	CONTENT_TYPE,
	createMetricsServer,
	createRefreshStats,
	readMetricsConfig,
	refreshFinished,
	refreshStarted,
	renderMetrics,
	startMetricsServer,
} from './metrics.ts'
import { listen, resetHealth } from './health.ts'
import { createCachedFetcher } from './utils/cache.ts'
import { ShutdownScope } from './utils/shutdown.ts'

const servers: Server[] = []
afterEach(async () => {
	vi.restoreAllMocks()
	resetHealth()
	await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))))
})

async function listening(server: Server, port = 0) {
	servers.push(server)
	await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve))
	return (server.address() as AddressInfo).port
}

test('renders each cache as static families, with the last success only once known', () => {
	const articles = createRefreshStats()
	const projects = createRefreshStats()
	const text = renderMetrics({ articles, projects })
	expect(text).toMatch(/^# TYPE process_start_time_seconds gauge\nprocess_start_time_seconds \d+(\.\d+)?\n/)
	expect(text).not.toContain('last_success')
	const block = [
		'# TYPE articles_cache_refresh_failures_total counter',
		'articles_cache_refresh_failures_total 0',
		'# TYPE articles_cache_refresh_in_progress gauge',
		'articles_cache_refresh_in_progress 0',
		'# TYPE articles_cache_refresh_duration_seconds histogram',
		...['0.1', '0.25', '0.5', '1', '2.5', '5', '10', '30', '+Inf']
			.map((le) => `articles_cache_refresh_duration_seconds_bucket{le="${le}"} 0`),
		'articles_cache_refresh_duration_seconds_sum 0',
		'articles_cache_refresh_duration_seconds_count 0',
	].join('\n')
	expect(text.split('\n').slice(2).join('\n')).toBe(`${block}\n${block.replaceAll('articles_', 'projects_')}\n`)

	vi.useFakeTimers({ now: 1_797_076_740_000, toFake: ['Date', 'performance'] })
	refreshFinished(articles, refreshStarted(articles), true)
	const failing = refreshStarted(articles)
	vi.advanceTimersByTime(45_000)
	refreshFinished(articles, failing, false)
	vi.useRealTimers()
	const after = renderMetrics({ articles })
	expect(after).toContain('# TYPE articles_cache_last_success_timestamp_seconds gauge\narticles_cache_last_success_timestamp_seconds 1797076740\n')
	expect(after).toContain('articles_cache_refresh_failures_total 1\n')
	expect(after).toContain('articles_cache_refresh_duration_seconds_bucket{le="30"} 1\n')
	expect(after).toContain('articles_cache_refresh_duration_seconds_bucket{le="+Inf"} 2\n')
	expect(after).toContain('articles_cache_refresh_duration_seconds_count 2\n')
})

test('the output stays within the agent limits', () => {
	const text = renderMetrics()
	const samples = text.split('\n').filter((line) => line && !line.startsWith('#'))
	const families = text.split('\n').filter((line) => line.startsWith('# TYPE '))
	expect(Buffer.byteLength(text)).toBeLessThanOrEqual(64 * 1024)
	expect(families.length).toBeLessThanOrEqual(64)
	expect(samples.length).toBeLessThanOrEqual(128)
	expect(text.endsWith('\n')).toBe(true)
	for (const sample of samples) {
		expect(sample).toMatch(/^[a-z][a-z0-9]*(_[a-z0-9]+)*(\{le="[^"]+"\})? -?\d+(\.\d+)?$/)
	}
})

test('GET /metrics answers in text 0.0.4; nothing else is served', async () => {
	const port = await listening(createMetricsServer({ articles: createRefreshStats() }))
	const res = await fetch(`http://127.0.0.1:${port}/metrics`, { headers: { 'accept-encoding': 'gzip' } })
	expect(res.status).toBe(200)
	expect(res.headers.get('content-type')).toBe(CONTENT_TYPE)
	expect(res.headers.get('content-encoding')).toBeNull()
	const body = await res.text()
	expect(body).toContain('articles_cache_refresh_in_progress 0\n')
	expect(body.endsWith('\n')).toBe(true)

	expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(404)
	expect((await fetch(`http://127.0.0.1:${port}/metrics/`)).status).toBe(404)
	expect((await fetch(`http://127.0.0.1:${port}/metrics`, { method: 'POST' })).status).toBe(405)
})

test('a scrape never loads, refreshes or extends a cache', async () => {
	vi.useFakeTimers({ now: 1_797_076_800_000, toFake: ['Date'] })
	try {
		const stats = createRefreshStats()
		const upstream = vi.fn(async () => 'data')
		const load = createCachedFetcher({ label: 'test', ttlMs: 60_000, fetch: upstream, stats })
		const port = await listening(createMetricsServer({ articles: stats }))
		const scrape = async () => (await fetch(`http://127.0.0.1:${port}/metrics`)).text()

		await scrape()
		expect(upstream).not.toHaveBeenCalled()
		expect(stats.count).toBe(0)

		await load()
		vi.setSystemTime(1_797_076_800_000 + 120_000)
		const expired = await scrape()
		expect(await scrape()).toBe(expired)
		expect(upstream).toHaveBeenCalledTimes(1)
		expect(stats.count).toBe(1)

		await load()
		expect(upstream).toHaveBeenCalledTimes(2)
	} finally {
		vi.useRealTimers()
	}
})

test('the listener is opt-in, on loopback unless 0.0.0.0 is asked for', () => {
	expect(readMetricsConfig({})).toEqual({ enabled: false })
	expect(readMetricsConfig({ METRICS_PORT: '' })).toEqual({ enabled: false })
	expect(readMetricsConfig({ METRICS_HOST: '0.0.0.0' })).toEqual({ enabled: false })
	for (const port of ['0', '65536', '99999', '-1', '09464', '9464x', ' 9464', '1e3', '0x10']) {
		expect(readMetricsConfig({ METRICS_PORT: port })).toMatchObject({ enabled: false, error: expect.any(String) })
	}
	expect(readMetricsConfig({ METRICS_PORT: '1' })).toEqual({ enabled: true, port: 1, host: '127.0.0.1' })
	expect(readMetricsConfig({ METRICS_PORT: '65535' })).toEqual({ enabled: true, port: 65535, host: '127.0.0.1' })
	expect(readMetricsConfig({ METRICS_PORT: '9464', METRICS_HOST: '::1' })).toMatchObject({ host: '::1' })
	expect(readMetricsConfig({ METRICS_PORT: '9464', METRICS_HOST: '0.0.0.0' })).toMatchObject({ host: '0.0.0.0' })
	for (const host of ['203.0.113.10', 'localhost', '::', 'example.com']) {
		expect(readMetricsConfig({ METRICS_PORT: '9464', METRICS_HOST: host })).toMatchObject({ enabled: false })
	}
})

test('the listener yields to every configured app port', () => {
	const appPorts = [3000, 7979, 2222, 9418]
	for (const port of appPorts) {
		for (const METRICS_HOST of [undefined, '::1', '0.0.0.0']) {
			expect(readMetricsConfig({ METRICS_PORT: String(port), METRICS_HOST }, appPorts))
				.toMatchObject({ enabled: false, error: expect.any(String) })
		}
	}
	expect(readMetricsConfig({ METRICS_PORT: '9464' }, appPorts)).toEqual({ enabled: true, port: 9464, host: '127.0.0.1' })
})

test('on an app port it warns, starts nothing, and that app server still listens', async () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
	const root = new ShutdownScope('root')
	const port = await listening(createServer())
	await new Promise((resolve) => servers.pop()!.close(resolve))
	// The order of server/index.ts: metrics starts before the finger, SSH and git servers listen.
	for (const METRICS_HOST of ['127.0.0.1', '0.0.0.0']) {
		expect(startMetricsServer({ METRICS_PORT: String(port), METRICS_HOST }, root, [3000, port])).toBeUndefined()
	}
	expect(warn).toHaveBeenCalledTimes(2)
	expect(warn).toHaveBeenCalledWith('[metrics] not started: METRICS_PORT must differ from the web, finger, SSH and git ports')
	const app = createTcpServer()
	const fatal = vi.fn()
	listen('finger', app, port, fatal)
	await new Promise((resolve) => app.once('listening', resolve))
	await new Promise((resolve) => setTimeout(resolve, 50))
	expect(fatal).not.toHaveBeenCalled()
	await new Promise((resolve) => app.close(resolve))
})

test('starts on loopback, closes with its scope, and a bad setting starts nothing', async () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
	vi.spyOn(console, 'log').mockImplementation(() => {})
	const root = new ShutdownScope('root')
	expect(startMetricsServer({}, root, [])).toBeUndefined()
	expect(startMetricsServer({ METRICS_PORT: '70000' }, root, [])).toBeUndefined()
	expect(warn).toHaveBeenCalledTimes(1)

	const free = await listening(createServer())
	await new Promise((resolve) => servers.pop()!.close(resolve))
	const server = startMetricsServer({ METRICS_PORT: String(free) }, root, [3000])!
	await new Promise((resolve) => server.once('listening', resolve))
	expect(server.address()).toMatchObject({ address: '127.0.0.1', port: free })

	const ctx = { deadline: new AbortController().signal, childrenClosed: Promise.resolve() }
	await root.close(ctx)
	expect(server.listening).toBe(false)
})

test('a port that cannot be bound only warns', async () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
	const exit = vi.spyOn(process, 'exit')
	const taken = await listening(createServer())
	const root = new ShutdownScope('root')
	const server = startMetricsServer({ METRICS_PORT: String(taken) }, root, [])!
	await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(`[metrics] could not listen on 127.0.0.1:${taken}: EADDRINUSE`))
	expect(server.listening).toBe(false)
	expect(exit).not.toHaveBeenCalled()
	// Its scope is already done, so shutting down does not wait for it.
	await root.close({ deadline: new AbortController().signal, childrenClosed: Promise.resolve() })
})
