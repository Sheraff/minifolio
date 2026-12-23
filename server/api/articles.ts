import { fetchGitHubGraphql } from '#server/api/githubApi.ts'
import { publicLog } from '#server/public-logs.ts'
import { createCachedFetcher } from '#server/utils/cache.ts'
import { cacheStats } from '#server/metrics.ts'
import * as v from 'valibot'
import { parse as parseYaml } from 'yaml'

const ONE_HOUR_MS = 60 * 60 * 1000
const FETCH_TIMEOUT_MS = 30 * 1000
const TANSTACK_URL = 'https://tanstack.com'
const AUTHOR = 'Florian Pellet'

// The posts are read from the source of tanstack.com, because its RSS feed
// only lists the 50 latest posts of all authors: older articles drop out of it.
const BLOG_POSTS_QUERY = `
	query {
		repository(owner: "TanStack", name: "tanstack.com") {
			object(expression: "HEAD:src/blog") {
				... on Tree {
					entries {
						name
						object {
							... on Blob { text }
						}
					}
				}
			}
		}
	}
`

type TanstackArticle = {
	title: string
	link: string
	guid: string
	pubDate: string
	author: string
	description: string
	imageUrl: string | null
}

type TanstackArticlesResponse = {
	articles: TanstackArticle[]
}

const blogPostsResponseSchema = v.object({
	data: v.object({
		repository: v.object({
			object: v.object({
				entries: v.array(v.object({
					name: v.string(),
					object: v.nullable(v.object({ text: v.optional(v.nullable(v.string())) })),
				})),
			}),
		}),
	}),
})

const frontmatterSchema = v.object({
	title: v.string(),
	published: v.pipe(v.string(), v.isoDate()),
	excerpt: v.string(),
	authors: v.array(v.string()),
	draft: v.optional(v.boolean(), false),
	unlisted: v.optional(v.boolean(), false),
	headerImage: v.optional(v.string()),
})

const authorsFormat = new Intl.ListFormat('en-US', { style: 'long', type: 'conjunction' })

const loadTanstackArticles = createCachedFetcher<TanstackArticlesResponse>({
	label: 'articles',
	ttlMs: ONE_HOUR_MS,
	fetch: fetchTanstackArticlesFromGitHub,
	stats: cacheStats.articles,
	onUpdate(data, previous) {
		const prevCount = previous?.articles.length
		if (prevCount !== undefined && data.articles.length > prevCount) {
			publicLog("[data] new article")
		}
	},
})

async function fetchTanstackArticlesFromGitHub(): Promise<TanstackArticlesResponse> {
	publicLog("[data] fetching articles")
	const response = await fetchGitHubGraphql(BLOG_POSTS_QUERY, {}, AbortSignal.timeout(FETCH_TIMEOUT_MS))
	return { articles: readTanstackArticles(response, new Date()) }
}

/** The published articles of AUTHOR, latest first. A post that cannot be read is skipped. */
export function readTanstackArticles(response: unknown, now: Date): TanstackArticle[] {
	const today = now.toISOString().slice(0, 10)

	return v.parse(blogPostsResponseSchema, response).data.repository.object.entries
		.flatMap(({ name, object }) => {
			const post = name.endsWith('.md') && object?.text ? readPost(object.text) : undefined
			if (!post || post.draft || post.unlisted || post.published > today) return []
			if (!post.authors.includes(AUTHOR)) return []
			return [{ ...post, slug: name.slice(0, -'.md'.length) }]
		})
		.sort((a, b) => b.published.localeCompare(a.published))
		.map((post) => {
			const link = `${TANSTACK_URL}/blog/${post.slug}`
			return {
				title: post.title,
				link,
				guid: link,
				pubDate: new Date(`${post.published}T12:00:00Z`).toUTCString(),
				author: authorsFormat.format(post.authors),
				description: post.excerpt,
				imageUrl: post.image ? new URL(post.image, TANSTACK_URL).href : null,
			}
		})
}

function readPost(markdown: string) {
	const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(markdown)
	if (!match) return undefined

	const [, yaml, body] = match
	let data: unknown
	try {
		data = parseYaml(yaml)
	} catch {
		return undefined
	}

	const frontmatter = v.safeParse(frontmatterSchema, data)
	if (!frontmatter.success) return undefined

	// Like tanstack.com, use the first image of the post when none is named.
	const image = frontmatter.output.headerImage ?? /!\[[^\]]*\]\(([^)\s]+)/.exec(body)?.[1]
	return { ...frontmatter.output, image }
}

export async function fetchTanstackArticles() {
	return loadTanstackArticles()
}
