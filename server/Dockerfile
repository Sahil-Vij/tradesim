# The server image, used for the API, both workers and the migrate step. Build from the repo
# root (the lockfile lives there): docker build -f server/Dockerfile .
#
# Node 24 runs the TypeScript directly, the same way `npm run dev` does, so there's no build
# step and what runs in production is the code in the repo.
FROM node:24-alpine

WORKDIR /app
ENV NODE_ENV=production

# Manifests first, so a code change doesn't reinstall dependencies. web/package.json is here
# only because the workspace lockfile lists it; none of the web app goes in the image.
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --workspace server --omit=dev --ignore-scripts && npm cache clean --force

COPY server/src server/src
COPY server/migrations server/migrations

WORKDIR /app/server
USER node
EXPOSE 4000
CMD ["node", "src/index.ts"]
