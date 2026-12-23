# Деплой на постоянный хостинг

Сервер слушает `0.0.0.0`, порт берёт из `PORT`, WebSocket живёт на том же порту — подходит любой хостинг Node.js/Docker.

## Render.com (бесплатно, без карты, WebSocket поддерживается)

1. Залейте папку проекта в репозиторий GitHub (приватный подойдёт).
2. На render.com: **New → Web Service** → подключите репозиторий.
3. Настройки: Runtime **Node**, Build Command `npm install`, Start Command `npm start`, Instance Type **Free**.
   Либо **New → Blueprint** — Render сам прочитает `render.yaml`.
4. Deploy → получите адрес вида `https://mafia-online-xxxx.onrender.com`.

Нюанс бесплатного тарифа: после ~15 минут простоя сервис засыпает, первое открытие занимает ~30 секунд. Активная игра не засыпает.

## Railway (CLI, без ручной настройки)

```bash
npm i -g @railway/cli
railway login
railway init
railway up
railway domain    # выдаст публичный https-адрес
```

## Fly.io (Docker)

```bash
fly launch   # Dockerfile уже в проекте
fly deploy
```

## Свой VPS / Docker

```bash
docker build -t mafia .
docker run -d --name mafia -p 127.0.0.1:3000:3000 --restart always mafia
```

Сверху — nginx/caddy с HTTPS (WebSocket проксируется стандартным `proxy_pass` с `Upgrade`/`Connection`).
Без Docker: `npm install && npm start` под `pm2` (`pm2 start server.js --name mafia`).
