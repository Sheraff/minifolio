import { expect, test, vi } from 'vitest'
import {
	CONTENT_TYPE,
	createRefreshStats,
	metrics,
	refreshFinished,
	refreshStarted,
	renderMetrics,
} from './metrics.ts'
import { createCachedFetcher } from './utils/cache.ts'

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
	for (const sample of samples) {
		expect(sample).toMatch(/^[a-z][a-z0-9]*(_[a-z0-9]+)*(\{le="[^"]+"\})? -?\d+(\.\d+)?$/)
	}
})

test('GET answers text 0.0.4, not cached; HEAD only the headers; other methods 405', async () => {
	const stats = { articles: createRefreshStats() }
	const app = metrics(stats)
	const headers = (res: Response) => [res.status, res.headers.get('Content-Type'), res.headers.get('Cache-Control')]

	const res = await app.request('/')
	expect(headers(res)).toEqual([200, CONTENT_TYPE, 'no-store'])
	expect(await res.text()).toBe(renderMetrics(stats))

	const head = await app.request('/', { method: 'HEAD' })
	expect(headers(head)).toEqual([200, CONTENT_TYPE, 'no-store'])
	expect(await head.text()).toBe('')

	for (const method of ['POST', 'PUT', 'DELETE']) {
		const res = await app.request('/', { method })
		expect([res.status, res.headers.get('Allow')]).toEqual([405, 'GET, HEAD'])
	}
})

test('a scrape never loads, refreshes or extends a cache', async () => {
	vi.useFakeTimers({ now: 1_797_076_800_000, toFake: ['Date'] })
	try {
		const stats = createRefreshStats()
		const upstream = vi.fn(async () => 'data')
		const load = createCachedFetcher({ label: 'test', ttlMs: 60_000, fetch: upstream, stats })
		const app = metrics({ articles: stats })
		const scrape = async () => (await app.request('/')).text()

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
