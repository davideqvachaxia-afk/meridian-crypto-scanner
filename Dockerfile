FROM mcr.microsoft.com/playwright:v1.61.1-noble
WORKDIR /app
COPY package*.json ./
# SQLite is persistent server state. Build tools are included so the native
# SQLite binding can fall back to a source build on any supported VPS image.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && npm install --omit=dev \
  && rm -rf /var/lib/apt/lists/*
COPY . .
ENV NODE_ENV=production
ENV HEADLESS=true
EXPOSE 3000
CMD ["npm", "start"]
