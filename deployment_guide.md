# Keepalive: GCP VM Deployment Guide

This guide deploys Keepalive on one Debian GNU/Linux 13 (Trixie) GCP Compute
Engine VM. Nginx serves
the React application and reverse-proxies `/api/` to the Node.js backend.
PostgreSQL and Redis run as private Docker containers on the same VM. The
backend (including its BullMQ workers) runs under systemd.

## 1. What you will deploy

```text
Internet
  |
  v
GCP firewall: TCP 80, 443
  |
  v
Nginx
  |-- /              -> React static files
  `-- /api/, /health -> Node.js on 127.0.0.1:3000 (systemd)
                              |-- PostgreSQL (Docker, localhost only)
                              `-- Redis (Docker, localhost only)
```

Use a domain such as `monitor.example.com` in the commands below. Replace all
placeholder values (`monitor.example.com`, `YOUR_*`) before running them.

## 2. Prerequisites and decisions

- A GCP project with billing enabled.
- A domain name whose DNS you can manage.
- A Debian GNU/Linux 13 (Trixie) VM. `e2-medium` (2 vCPU, 4 GB RAM) is a practical small
  production starting point. Monitoring many endpoints may need a larger VM.
- A Git repository URL accessible from the VM.
- An SSH key or Google Cloud Console SSH access.

This deployment intentionally exposes only ports 80 and 443. Do not expose
port 3000, PostgreSQL (5432), or Redis (6379) to the internet.

## 3. Create and secure the GCP VM

In Google Cloud Console:

1. Open **Compute Engine > VM instances > Create instance**.
2. Choose Debian GNU/Linux 13 (Trixie), `e2-medium`, and a region close to your users.
3. Allocate a **static external IP address** and attach it to the VM. This
   prevents the address changing after a stop/start event.
4. Keep the default boot disk at 20 GB or more; use 30 GB+ if check history
   will be retained for a long time.
5. Use OS Login or SSH keys. Do not allow password SSH authentication.

Create firewall rules in **VPC network > Firewall**:

| Name | Direction | Targets | Protocol/port | Source |
| --- | --- | --- | --- | --- |
| `allow-keepalive-http` | Ingress | VM network tag `keepalive-web` | TCP `80` | `0.0.0.0/0` |
| `allow-keepalive-https` | Ingress | VM network tag `keepalive-web` | TCP `443` | `0.0.0.0/0` |
| `allow-keepalive-ssh` | Ingress | VM network tag `keepalive-web` | TCP `22` | Your office/home IP range only |

Apply the `keepalive-web` network tag to the VM. Avoid an unrestricted SSH
rule; use IAP or a known IP range where possible.

Point a DNS `A` record for `monitor.example.com` to the VM's static external
IP. Wait for it to resolve before requesting the TLS certificate:

```bash
dig +short monitor.example.com
```

## 4. Initial server setup

SSH to the VM and install the required Debian packages:

```bash
sudo apt update
sudo apt upgrade -y
sudo apt install -y ca-certificates curl git gnupg nginx certbot python3-certbot-nginx ufw
```

Install Docker Engine and the Compose plugin from Docker's official Debian
repository. On a fresh VM, first remove any conflicting distribution packages:

```bash
sudo apt remove -y docker.io docker-compose docker-doc podman-docker containerd runc
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian trixie stable" | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo systemctl enable --now docker
docker --version
docker compose version
```

If Docker is already installed and in use, do not run the `apt remove` command;
verify its source and version instead. Docker manages its own firewall rules,
so published container ports can bypass UFW. The production Compose file in
this guide binds database and Redis ports only to `127.0.0.1`, which keeps them
unreachable from the public network.

Install Node.js 22 LTS (Node.js 20+ works, but use a maintained LTS release):

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node --version
npm --version
```

Create a non-login service user and application directory:

```bash
sudo useradd --system --create-home --home-dir /opt/keepalive --shell /usr/sbin/nologin keepalive
sudo mkdir -p /opt/keepalive/app
sudo chown -R keepalive:keepalive /opt/keepalive
```

Configure the host firewall. GCP firewall rules are still required; UFW is a
second, host-level layer:

```bash
sudo ufw allow OpenSSH
sudo ufw allow 'Nginx Full'
sudo ufw enable
sudo ufw status verbose
```

## 5. Fetch the application and install dependencies

Clone the repository as the service user. Substitute the real repository URL:

```bash
sudo -u keepalive git clone https://github.com/amh1k/keepalive-monitoring.git /opt/keepalive/app
cd /opt/keepalive/app
sudo -u keepalive npm ci
sudo -u keepalive npm --prefix monitoring-frontend ci
```

`npm ci` requires the committed lockfiles and installs the exact dependency
versions. Do not use `npm install` for normal production deployments.

## 6. Run PostgreSQL and Redis privately

The repository's `docker-compose.yaml` maps database and Redis ports onto the
host and contains development credentials. For production, create this separate
Compose file, which leaves both services reachable only from the VM itself.

Create `/opt/keepalive/docker-compose.production.yml`:

```yaml
services:
  postgres:
    image: postgres:15
    restart: unless-stopped
    environment:
      POSTGRES_USER: keepalive
      POSTGRES_PASSWORD: YOUR_LONG_RANDOM_DATABASE_PASSWORD
      POSTGRES_DB: keepalive
    volumes:
      - postgres_data:/var/lib/postgresql/data
    ports:
      - "127.0.0.1:5432:5432"
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U keepalive -d keepalive"]
      interval: 10s
      timeout: 5s
      retries: 5

  redis:
    image: redis:7-alpine
    restart: unless-stopped
    command: ["redis-server", "--appendonly", "yes"]
    volumes:
      - redis_data:/data
    ports:
      - "127.0.0.1:6379:6379"
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 10s
      timeout: 5s
      retries: 5

volumes:
  postgres_data:
  redis_data:
```

Protect the file because it contains a database password, then start it:

```bash
sudo chown root:keepalive /opt/keepalive/docker-compose.production.yml
sudo chmod 640 /opt/keepalive/docker-compose.production.yml
sudo docker compose -f /opt/keepalive/docker-compose.production.yml up -d
sudo docker compose -f /opt/keepalive/docker-compose.production.yml ps
```

Generate strong secrets locally or on the VM:

```bash
openssl rand -hex 32
openssl rand -hex 64
openssl rand -hex 64
```

Use a different value for the database password, access-token secret, and
refresh-token secret.

## 7. Configure production environment variables

Create `/etc/keepalive.env` as root:

```bash
sudo install -m 640 -o root -g keepalive /dev/null /etc/keepalive.env
sudoedit /etc/keepalive.env
```

Add these values, without quotes and with your actual secrets/domain:

```env
NODE_ENV=production
PORT=3000
FRONTEND_URL=https://monitor.example.com

DATABASE_URL=postgresql://keepalive:YOUR_LONG_RANDOM_DATABASE_PASSWORD@127.0.0.1:5432/keepalive?schema=public
REDIS_HOST=127.0.0.1
REDIS_PORT=6379

ACCESS_TOKEN_SECRET=YOUR_64_BYTE_HEX_ACCESS_SECRET
REFRESH_TOKEN_SECRET=YOUR_DIFFERENT_64_BYTE_HEX_REFRESH_SECRET
ACCESS_TOKEN_EXPIRY=15m
REFRESH_TOKEN_EXPIRY=7d
```

Keep `/etc/keepalive.env` out of Git. It is read by systemd, not by Nginx.

## 8. Apply migrations and build release assets

From the repository directory, generate the Prisma client, apply committed
migrations, build the backend, and build the frontend:

```bash
cd /opt/keepalive/app
sudo -u keepalive npm run build
sudo -u keepalive sh -c 'set -a; . /etc/keepalive.env; set +a; npx prisma migrate deploy'
sudo -u keepalive npm --prefix monitoring-frontend run build
```

Important migration notes:

- Use `npx prisma migrate deploy` in production. Never use `prisma migrate dev`
  there.
- Take a database backup before migrations that change existing tables.
- The frontend uses relative `/api/v1` URLs, so no frontend environment variable
  is needed for this same-domain Nginx setup.

## 9. Create the systemd backend service

Create `/etc/systemd/system/keepalive.service`:

```ini
[Unit]
Description=Keepalive API and monitoring workers
After=network-online.target docker.service
Wants=network-online.target
Requires=docker.service

[Service]
Type=simple
User=keepalive
Group=keepalive
WorkingDirectory=/opt/keepalive/app
EnvironmentFile=/etc/keepalive.env
ExecStart=/usr/bin/node /opt/keepalive/app/dist/src/index.js
Restart=always
RestartSec=5
TimeoutStopSec=30
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ReadWritePaths=/opt/keepalive/app

[Install]
WantedBy=multi-user.target
```

Enable it and inspect startup logs:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now keepalive
sudo systemctl status keepalive --no-pager
sudo journalctl -u keepalive -n 100 --no-pager
```

The backend should listen only locally. Verify before setting up Nginx:

```bash
curl -i http://127.0.0.1:3000/health
```

Expected result: HTTP `200` and JSON with `status` set to `UP`. A `503` means
Redis is not reachable; check the Docker container logs.

## 10. Configure Nginx

Create `/etc/nginx/sites-available/keepalive`:

```nginx
server {
    listen 80;
    listen [::]:80;
    server_name monitor.example.com;

    root /opt/keepalive/app/monitoring-frontend/dist;
    index index.html;

    # SPA fallback: client-side routes return the React entry point.
    location / {
        try_files $uri $uri/ /index.html;
    }

    # Preserve the API path when forwarding to Express.
    location /api/ {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 60s;
    }

    location = /health {
        proxy_pass http://127.0.0.1:3000/health;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Enable the site and test its configuration:

```bash
sudo ln -s /etc/nginx/sites-available/keepalive /etc/nginx/sites-enabled/keepalive
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl reload nginx
```

If Nginx returns `403` for static files, make sure it can traverse the parent
directories and read the built frontend:

```bash
sudo chmod o+x /opt /opt/keepalive /opt/keepalive/app /opt/keepalive/app/monitoring-frontend
sudo chmod -R o+rX /opt/keepalive/app/monitoring-frontend/dist
```

## 11. Enable HTTPS with Let's Encrypt

After DNS resolves and HTTP works, obtain a TLS certificate:

```bash
sudo certbot --nginx -d monitor.example.com --redirect
```

Verify renewal is configured:

```bash
sudo systemctl status certbot.timer --no-pager
sudo certbot renew --dry-run
```

Do not set `NODE_ENV=production` until HTTPS works. In this application,
production authentication cookies have the `Secure` flag and browsers will not
send them over plain HTTP.

## 12. Required logout correction

Before relying on production authentication, fix the logout cookie options in
`src/controllers/user.controller.ts`. The current logout code has:

```ts
secure: process.env.NODE_ENV !== "production",
```

It must match the login cookie setting:

```ts
secure: process.env.NODE_ENV === "production",
```

Without this correction, the browser may not clear secure production cookies on
logout. After changing it, rebuild and restart the service.

## 13. Final validation

Run these checks from the VM:

```bash
curl -I http://monitor.example.com
curl -I https://monitor.example.com
curl -sS https://monitor.example.com/health
sudo systemctl is-active keepalive nginx docker
sudo docker compose -f /opt/keepalive/docker-compose.production.yml ps
```

Then validate in a browser:

1. Open `https://monitor.example.com`.
2. Register the first user account.
3. Create a monitor for a known healthy URL, such as `https://example.com`.
4. Confirm checks appear and the monitor transitions to `UP`.
5. Log out and verify the app returns to the login page.

## 14. Deploy updates safely

For each release, make a database backup first, then run:

```bash
cd /opt/keepalive/app
sudo -u keepalive git pull --ff-only
sudo -u keepalive npm ci
sudo -u keepalive npm --prefix monitoring-frontend ci
sudo -u keepalive npm run build
sudo -u keepalive sh -c 'set -a; . /etc/keepalive.env; set +a; npx prisma migrate deploy'
sudo -u keepalive npm --prefix monitoring-frontend run build
sudo systemctl restart keepalive
sudo nginx -t
sudo systemctl reload nginx
sudo systemctl status keepalive --no-pager
```

`git pull --ff-only` refuses an unexpected server-side merge. If the deployed
release should be an exact tag or commit instead, use your normal release
process and check out that known revision before installing dependencies.

## 15. Backups and recovery

The PostgreSQL Docker volume contains the permanent application data. Redis can
be rebuilt, but its append-only volume preserves queued jobs across restarts.

Create an encrypted/off-VM backup strategy. At minimum, make daily PostgreSQL
dumps and copy them to a GCS bucket with a retention policy. A manual,
compressed backup:

```bash
sudo mkdir -p /var/backups/keepalive
sudo docker compose -f /opt/keepalive/docker-compose.production.yml exec -T postgres \
  pg_dump -U keepalive -d keepalive | gzip | sudo tee /var/backups/keepalive/keepalive-$(date +%F).sql.gz > /dev/null
```

Test restoration on a non-production database before depending on backups:

```bash
gunzip -c /var/backups/keepalive/keepalive-YYYY-MM-DD.sql.gz | \
  sudo docker compose -f /opt/keepalive/docker-compose.production.yml exec -T postgres \
  psql -U keepalive -d keepalive
```

For stronger resilience, use Cloud SQL for PostgreSQL and Memorystore for
Redis instead of local containers. This guide's single-VM design is simpler and
cost-effective, but the VM remains a single point of failure.

## 16. Operations and troubleshooting

Useful status and log commands:

```bash
sudo systemctl status keepalive nginx docker --no-pager
sudo journalctl -u keepalive -f
sudo docker compose -f /opt/keepalive/docker-compose.production.yml logs -f
sudo nginx -t
sudo tail -f /var/log/nginx/access.log /var/log/nginx/error.log
df -h
free -h
```

Common symptoms:

| Symptom | Likely cause and fix |
| --- | --- |
| `502 Bad Gateway` | The backend is stopped or failing. Check `journalctl -u keepalive -n 100`, then verify `curl http://127.0.0.1:3000/health`. |
| Health returns `503` | Redis is down or inaccessible. Inspect the Redis container and confirm `REDIS_HOST=127.0.0.1`. |
| Login loops or cookies missing | Ensure HTTPS is active, `FRONTEND_URL` exactly matches the public origin, and apply the logout correction above. |
| `404` after refreshing a dashboard page | Confirm Nginx `location /` uses `try_files ... /index.html`. |
| Database connection failure | Check PostgreSQL container health and the `DATABASE_URL` password/database/port. Containers in this guide use port `5432`, not local-development port `5433`. |
| Checks do not run | The Node service owns the workers. Inspect the `keepalive` journal and Redis logs. |

## 17. Ongoing security checklist

- Apply Debian security updates regularly and reboot when required.
- Keep Node.js, Docker images, and npm dependencies updated through tested
  releases.
- Restrict SSH at both GCP firewall and UFW; prefer OS Login/IAP and disable
  password authentication.
- Use long, unique secrets and rotate them if exposure is suspected. Rotating
  JWT secrets invalidates active sessions.
- Keep database/Redis ports private and never commit `/etc/keepalive.env` or
  the production Compose file.
- Monitor disk usage. Uptime check history grows continuously; define a data
  retention policy and add a cleanup job before the database becomes large.
- Test backups and certificate renewal, rather than only assuming they work.
