import { streamText } from 'hono/streaming'
import { factory } from './factory.ts'
import { fetchTanstackArticles } from './api/articles.ts'
import { fetchLabProjects, type LabProject } from './api/projects.ts'
import { publicLog } from './public-logs.ts'
import { simpleBotAgent } from './utils/simple-ua.ts'
import type {
  GitHubContributionsResponse,
  GitHubRepositoriesResponse,
  GitHubService,
} from './github/types.ts'

const siteUrl = 'https://florianpellet.com'
const siteHost = new URL(siteUrl).hostname
const labsUrl = 'https://sheraff.github.io'
const githubUrl = 'https://github.com/sheraff'
const blueskyUrl = 'https://bsky.app/profile/sheraff.dev'

type TanstackArticles = Awaited<ReturnType<typeof fetchTanstackArticles>>

function normalizeText(value: string) {
  return value.replace(/\s+/g, ' ').trim()
}

function formatDescription(value: string | null) {
  if (!value) {
    return ''
  }

  const description = normalizeText(value)
  if (description.length === 0) {
    return ''
  }

  return /[.!?]$/.test(description) ? `: ${description}` : `: ${description}.`
}

function appendListSection(lines: string[], title: string, items: string[]) {
  if (items.length === 0) {
    return
  }

  lines.push('', title, ...items)
}

function buildIntroSection() {
  return [
    '# Florian Pellet',
    '',
    '> Personal website and portfolio for Florian Pellet, also known as @sheraff.',
    '',
    '## Identity',
    `- Website: ${siteUrl}`,
    '- Name: Florian Pellet',
    '- Handle: @sheraff',
    '- Email: me@florianpellet.com',
    `- GitHub: ${githubUrl}`,
    `- Bluesky: ${blueskyUrl}`,
    '',
    '## Resume',
    `- HTML: ${siteUrl}/resume.html`,
    `- PDF: ${siteUrl}/resume.pdf`,
    `- Markdown: ${siteUrl}/resume.md`,
    '',
    '## Guidance',
    '- This file is the machine-readable summary for the website.',
    '- Prefer the JSON endpoints below when you need structured data.',
    '',
    '## Machine-readable endpoints',
    `- ${siteUrl}/api/github/contributions`,
    `- ${siteUrl}/api/github/repositories`,
    `- ${siteUrl}/api/articles/tanstack`,
    `- ${siteUrl}/api/projects`,
    '',
    '## Protocol access',
    `- SSH: use \`ssh name@${siteHost}\` to open the interactive terminal.`,
    `- Git: use \`git clone git://${siteHost}/\` to clone this site repository.`,
    `- Finger: use \`finger @${siteHost}\` to list users.`,
  ].join('\n') + '\n'
}

function buildContributionsSection(contributions: GitHubContributionsResponse) {
  return `\n## GitHub activity\n- Contributions in the last year: ${contributions.total.lastYear}\n`
}

function buildRepositoriesSection(repositories: GitHubRepositoriesResponse['repositories']) {
  const items = repositories
    .filter((repository) => repository.lastPullRequest)
    .slice(0, 16)
    .map((repository) => {
      const description = formatDescription(repository.description)
      return `- ${repository.nameWithOwner} (${repository.contributionCount} contributions, last active ${repository.lastContributedAt})${description} ${repository.url}`
    })

  const lines: string[] = []
  appendListSection(lines, '## Open source repositories', items)
  return lines.length > 0 ? `${lines.join('\n')}\n` : ''
}

function buildArticlesSection(articles: TanstackArticles['articles']) {
  const items = articles.map((article) =>
    `- ${article.title}. ${article.link}`,
  )

  const lines: string[] = []
  appendListSection(lines, '## Articles', items)
  return lines.length > 0 ? `${lines.join('\n')}\n` : ''
}

function buildProjectsSection(projects: LabProject[]) {
  const items = projects
    .filter((project) => project.image)
    .slice(0, 12)
    .map((project) => {
      const description = formatDescription(project.description)
      const tags = project.tags.length > 0 ? ` [tags: ${project.tags.join(', ')}]` : ''
      const url = new URL(project.url, labsUrl).toString()
      return `- ${project.title}${description}${tags}. ${url}`
    })

  const lines: string[] = []
  appendListSection(lines, '## Experiments', items)
  return lines.length > 0 ? `${lines.join('\n')}\n` : ''
}

type SectionResult = {
  key: string
  chunk: string
}

function createSectionPromise<T>(
  key: string,
  promise: Promise<T>,
  buildSection: (value: T) => string,
) {
  return promise
    .then((value): SectionResult => ({
      key,
      chunk: buildSection(value),
    }))
    .catch((error): SectionResult => {
      console.error(error)
      return { key, chunk: '' }
    })
}

export function llms(github: GitHubService) {
  const app = factory.createApp()
  app.get('/llms.txt', (c) => {
    publicLog(`[llm] crawling from ${simpleBotAgent(c.req.header('User-Agent'))}`)
    c.header('Cache-Control', 'public, max-age=3600')

    // The intro is sent right away, then each section as soon as its data loads.
    return streamText(c, async (stream) => {
      await stream.write(buildIntroSection())

      const pending = new Map<string, Promise<SectionResult>>([
        ['contributions', createSectionPromise('contributions', github.getContributions(), buildContributionsSection)],
        ['repositories', createSectionPromise('repositories', github.getRepositories(), ({ repositories }) => buildRepositoriesSection(repositories))],
        ['articles', createSectionPromise('articles', fetchTanstackArticles(), ({ articles }) => buildArticlesSection(articles))],
        ['projects', createSectionPromise('projects', fetchLabProjects(), buildProjectsSection)],
      ])

      while (pending.size > 0) {
        const { key, chunk } = await Promise.race(pending.values())
        pending.delete(key)
        if (chunk.length > 0) await stream.write(chunk)
      }
    })
  })
  return app
}
