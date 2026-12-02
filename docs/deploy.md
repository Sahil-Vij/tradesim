# Deploying tradesim

Two pieces:

- **The web app on Vercel.** A static Vite build. Vercel also forwards every `/api/*` request to the API, so the browser only ever talks to one origin.
- **Everything else on one VM** (Oracle Cloud Always Free, Ampere ARM, Mumbai). `deploy/compose.yml` runs Postgres, Redis, the migrate step, the API, the price worker, the order worker, and Caddy for HTTPS.

```
browser ──► vercel (web app, /api/* rewrite) ──► caddy :443 ──► api :4000 ──► postgres
                                                                          └─► redis ◄── prices worker (Binance)
                                                                                    └─► orders worker
```

## Why the API sits behind a Vercel rewrite

The refresh token is an `HttpOnly; Secure; SameSite=Strict` cookie scoped to `/api/auth` (see design.md, "Auth"). If the web app called `https://<vm>.sslip.io` directly, that would be a cross-site request: the browser wouldn't send a `SameSite=Strict` cookie, and every reload would sign the person out. Loosening it to `SameSite=None` would also mean adding CORS with credentials.

Rewriting `/api/*` on Vercel keeps the API on the web app's origin, the same as the Vite proxy does in development, so the cookie works unchanged and no CORS is needed.

The one exception is the live socket. Vercel rewrites don't carry WebSocket upgrades, so the browser connects straight to `wss://<API_HOST>/api/live`, set at build time with `VITE_LIVE_URL`. That's fine across origins: the socket sends the access token in a message, not a cookie. If it can't connect, the page polls instead.

## The VM

1. **Create the instance.** Oracle Cloud → Compute → Instances → Create. Image: Ubuntu 24.04 (aarch64). Shape: VM.Standard.A1.Flex, 2 OCPU / 12 GB is plenty (Always Free allows 4 / 24). Add the deploy public key, `~/.ssh/tradesim_oracle.pub`.
2. **Open ports 80 and 443.** Two places, both needed:
   - The subnet's security list: ingress TCP 80 and 443 from `0.0.0.0/0` (and UDP 443 for HTTP/3).
   - The VM's own firewall. Oracle's Ubuntu images ship iptables rules that reject everything but SSH:
     ```sh
     sudo iptables -I INPUT 6 -p tcp -m multiport --dports 80,443 -j ACCEPT
     sudo iptables -I INPUT 6 -p udp --dport 443 -j ACCEPT
     sudo netfilter-persistent save
     ```
3. **Install Docker:** `curl -fsSL https://get.docker.com | sudo sh && sudo usermod -aG docker ubuntu`, then log out and back in.
4. **Get the code and configure it:**
   ```sh
   git clone https://github.com/Sahil-Vij/tradesim.git && cd tradesim/deploy
   cp .env.example .env
   ```
   In `.env`: `API_HOST` is the public IP with dashes plus `.sslip.io` (e.g. `140-238-1-2.sslip.io`) until there's a domain. `POSTGRES_PASSWORD` from `openssl rand -hex 24` (hex because it goes into a URL), `JWT_SECRET` from `openssl rand -hex 32`.
5. **Start it:** `docker compose up -d --build`. The image builds on the VM itself, so it's ARM without any cross-building. Caddy gets a Let's Encrypt certificate on the first request.
6. **Check it:** `curl https://$API_HOST/api/health` → `{"status":"ok"}`. `docker compose ps` should show everything up and `migrate` exited 0; `docker compose logs prices` should say `price feed: connected`.

## Vercel

1. Import the GitHub repo. Root directory: `web`. Framework: Vite. Build command and output (`npm run build`, `dist`) are detected.
2. Add `web/vercel.json` with the real API host, then push:
   ```json
   {
     "rewrites": [{ "source": "/api/:path*", "destination": "https://<API_HOST>/api/:path*" }]
   }
   ```
   It's committed per deployment rather than here, because the host isn't known until the VM exists, and Vercel can't read environment variables in rewrites.
3. In the project's environment variables, set `VITE_LIVE_URL` to `wss://<API_HOST>/api/live` and redeploy, so live prices skip the rewrite.

## Updating

```sh
cd tradesim && git pull && cd deploy && docker compose up -d --build
```

Compose rebuilds the image, reruns `migrate` (a no-op if there's nothing new), and replaces the API and workers. Postgres, Redis and Caddy keep running, and their data lives in named volumes, so it survives this and reboots.

## Running it locally

The same stack runs on a laptop with `API_HOST=localhost` (Caddy then uses its own local certificate; `curl -k https://localhost/api/health`). The project is named `tradesim-prod`, so it never touches the dev containers from the root `docker-compose.yml`. `docker compose down -v` removes it and its data.

## Backups

Not automated yet. A nightly `docker compose exec -T postgres pg_dump -U tradesim tradesim | gzip > ~/backups/$(date +%F).sql.gz` from cron is the first step; copying those off the VM is the second.
