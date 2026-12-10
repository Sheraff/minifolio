import { expect, test, vi } from 'vitest'

import type { GitHubContributionsResponse, GitHubService } from '../github/types.ts'
import { api } from './index.ts'

const contributions: GitHubContributionsResponse = {
	total: { lastYear: 3 },
	contributions: [{ date: '2026-12-01', count: 3, level: 1 }],
}

function createApp(github: Partial<GitHubService> = {}) {
	return api({
		getContributions: async () => contributions,
		getRepositories: async () => ({ repositories: [] }),
		...github,
	} as GitHubService)
}

test('answers the loaded data as JSON, cached for an hour', async () => {
	const res = await createApp().request('/github/contributions')

	expect(res.status).toBe(200)
	expect(res.headers.get('Cache-Control')).toBe('public, max-age=3600')
	await expect(res.json()).resolves.toEqual(contributions)
})

test('a HEAD request answers the headers without loading the data', async () => {
	const getContributions = vi.fn(async () => contributions)
	const res = await createApp({ getContributions }).request('/github/contributions', { method: 'HEAD' })

	expect(res.status).toBe(200)
	expect(res.headers.get('Cache-Control')).toBe('public, max-age=3600')
	expect(await res.text()).toBe('')
	expect(getContributions).not.toHaveBeenCalled()
})

test('answers a 502 that is not cached when loading fails', async () => {
	vi.spyOn(console, 'error').mockImplementation(() => {})
	const res = await createApp({
		getContributions: async () => { throw new Error('GitHub is down') },
	}).request('/github/contributions')

	expect(res.status).toBe(502)
	expect(res.headers.get('Cache-Control')).toBe('no-store')
	await expect(res.json()).resolves.toEqual({ error: 'Unable to load GitHub contributions' })
})

test('an unknown API route is a 404', async () => {
	const app = createApp()

	expect((await app.request('/nope')).status).toBe(404)
	expect((await app.request('/github/nope/deeper')).status).toBe(404)
})
