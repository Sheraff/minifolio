import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createRefreshStats } from '#server/metrics.ts'
import { createCachedFetcher } from './cache.ts'

const HOUR = 60 * 60 * 1000
const T0 = 1_797_076_800_000

beforeEach(() => {
	vi.useFakeTimers({ now: T0, toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] })
	vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
})

/** A fetch that settles after `ms` of fake time, with the next queued outcome. */
function fakeFetch(ms: number, outcomes: ('ok' | 'fail')[]) {
	let n = 0
	return vi.fn(() => new Promise<number>((resolve, reject) => {
		const outcome = outcomes[n++] ?? 'ok'
		setTimeout(() => outcome === 'ok' ? resolve(n) : reject(new Error('down')), ms)
	}))
}

function setup(outcomes: ('ok' | 'fail')[] = [], ms = 300) {
	const stats = createRefreshStats()
	const fetch = fakeFetch(ms, outcomes)
	const load = createCachedFetcher({ label: 'test', ttlMs: HOUR, fetch, stats })
	return { stats, fetch, load }
}

test('a cold load counts one successful refresh, a warm load none', async () => {
	const { stats, fetch, load } = setup()
	const first = load()
	expect(stats.inProgress).toBe(true)
	await vi.advanceTimersByTimeAsync(300)
	await expect(first).resolves.toBe(1)
	expect(stats).toEqual({
		lastSuccessSeconds: (T0 + 300) / 1000,
		failures: 0,
		inProgress: false,
		buckets: [0, 0, 1, 1, 1, 1, 1, 1],
		durationSum: 0.3,
		count: 1,
	})

	await vi.advanceTimersByTimeAsync(HOUR / 2)
	await expect(load()).resolves.toBe(1)
	expect(fetch).toHaveBeenCalledTimes(1)
	expect(stats.count).toBe(1)
})

test('concurrent loads share and count one refresh', async () => {
	const { stats, fetch, load } = setup()
	const loads = Promise.all([load(), load(), load()])
	await vi.advanceTimersByTimeAsync(300)
	await expect(loads).resolves.toEqual([1, 1, 1])
	expect(fetch).toHaveBeenCalledTimes(1)
	expect(stats.count).toBe(1)
})

test('a cold failure counts and keeps the last success unknown', async () => {
	const { stats, load } = setup(['fail'], 40)
	const first = load()
	const settled = expect(first).rejects.toThrow('down')
	await vi.advanceTimersByTimeAsync(40)
	await settled
	expect(stats).toMatchObject({ lastSuccessSeconds: undefined, failures: 1, inProgress: false, count: 1 })
	expect(stats.buckets).toEqual([1, 1, 1, 1, 1, 1, 1, 1])
})

test('a stale fallback counts its failure without advancing the last success, and each retry counts', async () => {
	const { stats, fetch, load } = setup(['ok', 'fail', 'fail', 'ok'], 2_000)
	const first = load()
	await vi.advanceTimersByTimeAsync(2_000)
	await first
	const lastSuccess = stats.lastSuccessSeconds

	// The scheduled refresh after the TTL fails: callers get the stale value.
	await vi.advanceTimersByTimeAsync(HOUR + 1)
	const stale = load()
	await vi.advanceTimersByTimeAsync(2_000)
	await expect(stale).resolves.toBe(1)
	expect(stats).toMatchObject({ lastSuccessSeconds: lastSuccess, failures: 1, count: 2 })

	// Each retry is one more attempt.
	await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 2_000)
	expect(stats).toMatchObject({ lastSuccessSeconds: lastSuccess, failures: 2, count: 3 })
	await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 2_000)
	expect(fetch).toHaveBeenCalledTimes(4)
	expect(stats.failures).toBe(2)
	expect(stats.count).toBe(4)
	expect(stats.lastSuccessSeconds).toBeGreaterThan(lastSuccess!)
	expect(stats.durationSum).toBe(8)
	expect(stats.buckets).toEqual([0, 0, 0, 0, 4, 4, 4, 4])
})
