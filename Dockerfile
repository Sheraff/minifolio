# The image the site runs from: the built app, the packages it loads when it
# runs, and git. Node and pnpm are the versions package.json names.

FROM docker.io/library/node:26.14.0-alpine AS pnpm
# Node 26 no longer brings corepack, so pnpm is installed by name.
RUN npm install --global pnpm@12.26.0
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

# The build. It needs git twice: `pnpm git:build` makes the repository that
# is served for cloning (dist/minifolio.git), and `pnpm build` puts this
# repository's own `git log` on the site, so .git has to be in the build
# context. Chrome is not needed: the images and the PDF it makes are committed
# in public/.
FROM pnpm AS build
RUN apk add --no-cache git
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm git:build
RUN pnpm build

# The packages the server loads when it runs, without the build tools.
FROM pnpm AS packages
RUN pnpm install --frozen-lockfile --prod

FROM docker.io/library/node:26.14.0-alpine
# The git server answers a clone by running `git upload-pack`.
RUN apk add --no-cache git
ENV NODE_ENV=production
WORKDIR /app

# The two places the server writes to. A volume mounted on either takes over
# the folder's owner, so the app can write to a new, empty one.
ENV MINIFOLIO_DATABASE_PATH=/state/production.sqlite
RUN mkdir /state /app/logs && chown node:node /state /app/logs

COPY --from=packages /app/node_modules ./node_modules
COPY package.json ./
# The database migrations, run when the server starts.
COPY drizzle ./drizzle
# The files of the toy terminal, read by the SSH server.
COPY fs ./fs
# The built site and server, and the repository served for cloning.
COPY --from=build /app/dist ./dist
# While it runs, the server renders the home page and saves it as
# dist/client/index.html. Nothing under /app can be written to in the
# container, so that one file is a link into /tmp, which can.
RUN ln -sf /tmp/index.html dist/client/index.html

USER node
# Web, SSH, finger, git. These are the ports inside the container; which ports
# of the machine lead to them is decided where the container is started.
EXPOSE 3000 2222 7979 9418
LABEL dev.sheraff.hive.prometheus=":3000/internal/metrics"
# The GitHub token is read from /app/.env when that file is there. The SSH
# host key is expected at /app/.ssh_host_ed25519_key.
CMD ["node", "--env-file-if-exists=.env", "dist/server/server.js", "--port", "3000", "--ssh", "2222", "--finger", "7979", "--git", "9418"]
