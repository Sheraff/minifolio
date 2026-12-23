import { expect, test } from 'vitest'

import { readTanstackArticles } from './articles.ts'

const now = new Date('2026-12-23T10:00:00Z')

function response(posts: Record<string, string>) {
	const entries = Object.entries(posts).map(([name, text]) => ({ name, object: { text } }))
	return { data: { repository: { object: { entries } } } }
}

function post(frontmatter: string, body = '') {
	return `---\n${frontmatter}\n---\n\n${body}`
}

const mine = 'title: Mine\nexcerpt: About it\npublished: 2025-11-18\nauthors:\n  - Florian Pellet'

test('reads a post into an article', () => {
	const articles = readTanstackArticles(response({
		'tree-rewrite.md': post(
			`title: "Router's rewrite: a trie"\nexcerpt: About it\npublished: 2025-11-18\nauthors:\n  - Manuel Schiller\n  - Florian Pellet`,
			'![A header](/blog-assets/tree-rewrite/header.jpg)\n\n![Another](/other.png)',
		),
	}), now)

	expect(articles).toEqual([{
		title: "Router's rewrite: a trie",
		link: 'https://tanstack.com/blog/tree-rewrite',
		guid: 'https://tanstack.com/blog/tree-rewrite',
		pubDate: 'Tue, 18 Nov 2025 12:00:00 GMT',
		author: 'Manuel Schiller and Florian Pellet',
		description: 'About it',
		imageUrl: 'https://tanstack.com/blog-assets/tree-rewrite/header.jpg',
	}])
})

test('keeps every article however many newer posts there are, latest first', () => {
	const others = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [
		`other-${i}.md`,
		post('title: Other\nexcerpt: Text\npublished: 2026-12-01\nauthors:\n  - Someone Else'),
	]))
	const articles = readTanstackArticles(response({
		'old.md': post(mine),
		...others,
		'new.md': post(mine.replace('2025-11-18', '2026-08-14')),
	}), now)

	expect(articles.map(({ link }) => link)).toEqual([
		'https://tanstack.com/blog/new',
		'https://tanstack.com/blog/old',
	])
})

test('leaves out posts that are not public, not by the author or not readable', () => {
	const articles = readTanstackArticles(response({
		'draft.md': post(`${mine}\ndraft: true`),
		'unlisted.md': post(`${mine}\nunlisted: true`),
		'future.md': post(mine.replace('2025-11-18', '2026-12-24')),
		'contributor.md': post(mine.replace('Florian Pellet', 'Someone Else\ncontributors:\n  - Florian Pellet')),
		'broken.md': post('title: "unclosed'),
		'no-frontmatter.md': 'Florian Pellet',
		'listed.md': post(`${mine}\ndraft: false\nheaderImage: https://media.tanstack.com/poster.jpg`),
	}), now)

	expect(articles.map(({ link, imageUrl }) => [link, imageUrl])).toEqual([
		['https://tanstack.com/blog/listed', 'https://media.tanstack.com/poster.jpg'],
	])
})

test('throws when GitHub answers without the posts, so the cached articles are kept', () => {
	expect(() => readTanstackArticles({ data: { repository: { object: null } } }, now)).toThrow()
})
