FROM node:24-bookworm-slim
WORKDIR /app
COPY apps/mcp/package*.json ./apps/mcp/
RUN npm ci --prefix apps/mcp --omit=dev --ignore-scripts
COPY apps/mcp/src ./apps/mcp/src
COPY sdk/package.json ./sdk/package.json
COPY sdk/src/abort.ts sdk/src/index.ts sdk/src/components.ts sdk/src/events.ts ./sdk/src/
ENV NODE_ENV=production
USER node
EXPOSE 3002
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1:3002/healthz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "apps/mcp/src/http-main.ts"]
