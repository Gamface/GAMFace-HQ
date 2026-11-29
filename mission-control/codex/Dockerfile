# The Codex worker: OpenAI's Codex CLI, signed in with your ChatGPT account, doing coding jobs
# in the projects under ~/code (mounted at /workspace; nothing else of yours is in here).
FROM node:22-bookworm-slim

# git and ripgrep for Codex's own work; python3 and build tools are what most projects want
RUN apt-get update && apt-get install -y --no-install-recommends \
        git ca-certificates ripgrep python3 python3-venv build-essential curl \
    && rm -rf /var/lib/apt/lists/*
RUN npm install -g @openai/codex@0.168.0 && npm cache clean --force

WORKDIR /app
COPY server.mjs test.mjs ./
# Runs as the image's node user (uid 1000, the same as yours in WSL, so files it writes are yours)
RUN mkdir -p /codex-home /workspace && chown node:node /codex-home /workspace
ENV CODEX_HOME=/codex-home PORT=3060 WORKSPACE=/workspace
USER node
EXPOSE 3060
CMD ["node", "server.mjs"]
