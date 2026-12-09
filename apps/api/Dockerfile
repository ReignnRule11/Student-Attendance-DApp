# Retain the FastAPI image as an explicit opt-in target while the
# TypeScript/Hono API remains the frontend-compatible production runtime.
FROM python:3.12-slim AS legacy-fastapi
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /srv/api
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY app ./app
EXPOSE 8000
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]

# The final/default target is the currently integrated Hono API.
FROM node:24-alpine AS runtime
WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY src ./src

ENV NODE_ENV=production
ENV PORT=4000
ENV DATABASE_PATH=/data/attendance.db

RUN mkdir -p /data
EXPOSE 4000

CMD ["node", "src/index.ts"]
