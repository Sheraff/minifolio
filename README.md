# Minifolio

Personal website and portfolio for Florian Pellet, aka [@sheraff](https://github.com/sheraff). It is a Solid/Vite app served by a Hono/Node server, with live GitHub data, articles, code experiments, a browser terminal, optional SSH/finger/git protocol servers, generated OpenGraph images, and resume exports.

## What It Does

- Renders a terminal-inspired portfolio page with links, identity details, GitHub profile imagery, contribution activity, open-source repository contributions, TanStack articles, code experiments, live public logs, and a decorative generated git graph.
- Provides an interactive in-page terminal backed by `just-bash` and the virtual filesystem in `fs/`. It supports common shell commands plus custom commands such as `portfolio`, `mask`, `help`, `git`, `ll`, `whoami`, `hostname`, `history`, and tab completion.
- Serves the same toy terminal over SSH when the SSH server is enabled.
- Serves a small finger service with public user responses when the finger server is enabled.
- Serves a cloneable generated portfolio repository over the git protocol when the git server is enabled.
- Exposes structured JSON APIs for GitHub contributions, contributed repositories, TanStack articles, and lab projects.
- Streams a machine-readable `/llms.txt` summary for crawlers and LLMs.
- Maintains public, anonymous-ish activity logs over `/events` and `/events/stream`, shown in the side rail of the page.
- Generates resume Markdown/PDF exports and social preview images.

## Stack

- SolidJS with SSR/hydration
- Vite multi-environment build for client and server bundles
- Hono on Node for HTTP routing
- SQLite with Drizzle ORM for persisted GitHub data
- TypeScript, Valibot, `just-bash`, `ssh2`
- pnpm for package management

## Requirements

- Node `26.14.0` or compatible with this repo's direct TypeScript execution
- pnpm `12.26.0`
- Git
- A GitHub token for GitHub-backed endpoints: set `GITHUB_TOKEN` or `GH_TOKEN`
- Google Chrome for `resume:pdf` and OpenGraph image generation

Use `pnpm`, not `npm`, for project commands.

```bash
pnpm install
```

## Development

Start the web app in development mode:

```bash
pnpm dev --port 5743
```

Then open `http://localhost:5173`.

The web server only starts when `PORT` or `--port` is provided. Optional protocol servers can be started too:

```bash
pnpm dev --port=5173 --ssh=2222 --finger=7979 --git=9418
```

## Production

Build the app:

```bash
pnpm build
```

Start the production HTTP server:

```bash
pnpm start --port 3000
```

Run `pnpm git:build` before a production build when the generated git graph or cloneable git repository needs to be refreshed:

```bash
pnpm git:build
pnpm build
```

Enable optional production protocol servers with CLI flags:

```bash
pnpm start --port=3000 --ssh=22 --finger=79 --git=9418
```

Production SSH requires `.ssh_host_ed25519_key` in the project root. Development mode generates an ephemeral key if that file is missing.

GitHub snapshots and query windows are stored in SQLite. The default database is
`$XDG_STATE_HOME/minifolio/development.sqlite` in development and
`$XDG_STATE_HOME/minifolio/production.sqlite` in production, falling back to
`~/.local/state`. Set `MINIFOLIO_DATABASE_PATH` to override it. Production
startup runs the migrations in `drizzle/`, so deployments must include that
directory alongside `dist/`.

### Container image

Every push to `main` builds `ghcr.io/sheraff/minifolio:main` from the
`Dockerfile` (`.github/workflows/image.yml`). The image runs the server as the
`node` user on ports 3000 (HTTP), 2222 (SSH), 7979 (finger) and 9418 (git), and
works with a read-only root filesystem. It needs:

- `/state` writable, for the SQLite database (`MINIFOLIO_DATABASE_PATH` is set
  to `/state/production.sqlite`);
- `/app/logs` writable, for the public log saved at shutdown;
- a writable `/tmp`, where the prerendered home page is kept;
- `/app/.env` with `GITHUB_TOKEN`, and `/app/.ssh_host_ed25519_key`, readable
  by `node`.

The health route for a container health check is `/api/health`.

### Backups

The image ships `dist/server/backup.js` (source in `server/backup/`), which
exports and verifies the app's persisted state, one plain stream per file.
Bytes go to stdout or come from stdin, reports and errors go to stderr, and
any failure exits with status 1 (an export that fails may have written part of
its output: keep a file only when the command succeeded). It runs as `node`
next to the live server, with a read-only root filesystem, a writable `/tmp`
for its private temporary files (removed when it exits) and no network.

Run it with any non-interactive exec into the container, without a TTY, for
example `hive shell --app minifolio --` or `podman exec -i <container>`:

```bash
exec="podman exec -i minifolio"
$exec node dist/server/backup.js export-db > production.sqlite
$exec node dist/server/backup.js verify-db < production.sqlite
$exec node dist/server/backup.js export-logs > logs.tar
$exec node dist/server/backup.js verify-logs < logs.tar
```

- `export-db [--database PATH]` copies the database (`MINIFOLIO_DATABASE_PATH`
  by default) through a read-only connection, so every committed transaction is
  in the copy, including those still in the WAL, and none in progress is. The
  copy is a standalone SQLite file in rollback-journal mode, checked like
  `verify-db` does before it is written out. The live database is never
  migrated or written to.
- `verify-db` checks a database export: a complete SQLite file in
  rollback-journal mode, `PRAGMA integrity_check`, the app's tables, and on a
  private copy, that this version's migrations apply and give exactly the
  schema the server creates, and that every row can be read. Cached GitHub
  payloads whose shape the app no longer accepts are counted, not refused: the
  server fetches those again.
- `export-logs [--logs DIR]` writes the folder the server keeps its public log
  history in (`logs` in its working directory, `/app/logs` in the image) as a
  plain tar, with relative paths, regular files and folders only. A link or any
  other kind of file there stops the export.
- `verify-logs` reads a logs archive without extracting it: entries must be
  regular files or folders at relative paths, without `..`, and a
  `public-logs.json` must be a history the server can load.

The server writes `public-logs.json` only when it shuts down cleanly, so the
logs export holds the history as of the last shutdown: events logged since the
server last started are in memory only, and are not in any backup. Secrets
(`/app/.env`, the SSH host key) and the built site are not exported. Handling
secrets, packaging the files with a description (such as a `format.txt`),
checksums and retention are left to the script that calls these commands.

#### Restoring into empty storage

With the server stopped and new, empty volumes for `/state` and `/app/logs`,
run the image once without its server to restore each file. `restore-db`
verifies its input before it writes anything and refuses to replace an
existing database; extract the logs only once `verify-logs` accepted them:

```bash
run="podman run --rm -i --read-only --tmpfs /tmp --network none -v minifolio-state:/state -v minifolio-logs:/app/logs ghcr.io/sheraff/minifolio:main"
$run node dist/server/backup.js restore-db < production.sqlite
$run node dist/server/backup.js verify-logs < logs.tar && $run tar -xf - -C /app/logs < logs.tar
```

Then start the server as usual. It runs any migrations the restored database
is missing when it starts.

## HTTP Routes

- `/` serves the portfolio app.
- `/resume.html`, `/resume.pdf`, and `/resume.md` serve resume exports from `public/`.
- `/llms.txt` streams a text summary with identity, resume links, and live site data.
- `/uptime` returns process uptime as plain text.
- `/events` returns recent public log history as text or JSON, depending on `Accept`.
- `/events/stream` streams public logs using Server-Sent Events.
- `/og.png` serves the default OpenGraph image, with Bluesky and Twitter variants selected by crawler user agent.
- `/api/health` returns `{ "ok": true }`.
- `/api/github/contributions` returns the GitHub contribution calendar for `sheraff`.
- `/api/github/repositories` returns repositories `sheraff` has contributed to, excluding owned repositories.
- `/api/articles/tanstack` returns Florian Pellet's TanStack RSS articles.
- `/api/projects` returns lab project metadata from `https://sheraff.github.io/vite-labs/projects.json`.
- `/api/brew?drink=tea` returns `Steeping.`; `/api/brew?drink=coffee` returns HTTP `418`.

API responses are schema-validated. GitHub data is persisted in SQLite and refreshes daily; TanStack articles and lab projects are cached in memory and refresh hourly.

## Non-HTTP Entrypoints

- Browser terminal: type on the portfolio page, then press Enter. Try `help`, `ls`, `portfolio`, `cat contact.txt`, `cat stack.txt`, or `git log`.
- SSH terminal: `ssh florianpellet.com` in production, or `ssh -p 2222 localhost` in local development when `--ssh=2222` is enabled.
- Git clone: `git clone git://florianpellet.com/` in production, or `git clone git://localhost:9418/` when `--git=9418` is enabled and `pnpm git:build` has created `dist/minifolio.git`.
- Finger: `finger @florianpellet.com` in production, or query the local finger port when enabled.

## Generated Assets

- `pnpm git:build` creates `dist/minifolio.git` and updates `src/generated/minifolio.graph.json` from the scripted portfolio timeline in `scripts/build-git.ts`.
- `pnpm og:image` renders `public/og.png` using Chrome and `og.html`.
- `pnpm og:image:all` renders the default, Bluesky, and Twitter OpenGraph images.
- `pnpm resume:md` converts `public/resume.html` to `public/resume.md`.
- `pnpm resume:pdf` prints `public/resume.html` to `public/resume.pdf` using Chrome.

## Checks

```bash
pnpm check
pnpm test
pnpm db:check
```

Tests cover the browser/SSH terminal core, GitHub response transformations,
rate-limit handling, adaptive query splitting, SQLite snapshot persistence, and
the backup exports and their verification.

## Project Layout

- `src/` contains the Solid app, sections, terminal core, styles, OpenGraph renderer, and generated git graph JSON.
- `server/` contains the Hono web server, APIs, public log streaming, prerender runtime, SSH server, finger server, and git protocol server.
- `drizzle/` contains the SQLite migration history used at server startup.
- `fs/` is the virtual filesystem exposed inside the browser and SSH terminals.
- `public/` contains static assets, resume exports, OpenGraph images, `humans.txt`, `robots.txt`, and `security.txt`.
- `scripts/` contains generators for the git timeline/repository, OpenGraph screenshots, resume Markdown, CSS inlining, prerender manifests, and git log assets.
