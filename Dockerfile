FROM node:22-slim

RUN apt-get update && apt-get upgrade -y && apt-get install -y openssl && apt-get clean && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

# The process has the active key and a public port, so don't run it as root
USER node

EXPOSE 3018

LABEL git_repository="https://github.com/mahdiyari/hive-bridge"

CMD ["node", "--import", "tsx", "src/core/index.ts"]
