# Getting Started

Labby runs as a single container. Copy the repository `docker-compose.yml` and start it:

```bash
docker compose up -d
```

```yaml
services:
  labby:
    image: ghcr.io/samuelloranger/labby:latest
    restart: unless-stopped
    ports:
      - "8080:8080"
    volumes:
      - ./config:/app/config
```

Open `http://localhost:8080`, then add services from the Manage Services page.

## Widget Layout & Mobile Order

Use the grid (**Arrange widgets**) button in the header to reorder the dashboard in place — drag by the grip handle, use each card's ↑/↓ buttons, or pick a card up with **Space**, move it with the arrow keys, and drop it with **Space** again (**Escape** cancels). Changes save immediately, with Undo/Cancel/Reset in the arrange bar.

Phones (720px and under) can keep a separate order. On the Manage Services page, **Mobile order** lists every service with ↑/↓ buttons and a position picker; moving things there never changes the desktop order, and **Use desktop order** clears the custom phone order. Until customized, phones follow the desktop order as before. Both orders survive reloads and are included in backups; disabled services keep their slot but stay hidden.

## Configuration Storage

Labby stores configuration in SQLite at `config/labby.db`. The mounted `config/` directory must be writable by the user running the container.

If the database reports `SQLITE_READONLY`, set `user: "<uid>:<gid>"` in `docker-compose.yml` to match the owner of `config/`.

## Health Check

`GET /healthz` returns `200` when Labby can do its job and `503` when it can't: the database is not writable, the web app is missing, or the refresh timers have stopped. It works without login, so an uptime monitor can use it directly. The Docker image already runs it as its health check.

A monitored service being down does not make Labby unhealthy. An invalid dashboard config shows as `"config": false`, still with `200`.
