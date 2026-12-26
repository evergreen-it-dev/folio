# Folio Wiki on Dokploy

[Dokploy](https://dokploy.com/) is a self-hosted PaaS. Its templates are three
files: a Compose file, a `template.toml` that says which service gets a domain
and which values to generate, and a `meta.json` for the catalog.

**You need:** a Dokploy instance with a server of 2 GB RAM or more.

## Install from the Dokploy catalog

Folio is in the official [Dokploy template catalog](https://github.com/Dokploy/templates/tree/main/blueprints/foliowiki). In your project choose
**Create Service** > **Template**, search for **Folio**, and deploy. Dokploy
generates the domain, the database password and the secret for you. After the
first deploy, enable HTTPS on the domain (see [Using the template](#using-the-template)).

## Install now (without the catalog)

1. Create a project, then **Create Service** > **Compose**. Choose the
   **Docker Compose** type.
2. Paste [`docker-compose.yml`](docker-compose.yml) into the editor.
3. Open the **Environment** tab and set:

   ```bash
   PUBLIC_URL=https://wiki.example.com
   POSTGRES_PASSWORD=<run: openssl rand -hex 24>
   FOLIO_SECRET=<run: openssl rand -hex 32>
   ```

   `PUBLIC_URL` is the address people open; `FOLIO_SECRET` encrypts saved Git
   tokens and AI keys and must never change afterwards. Google and Cursor
   settings are optional: add `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
   `GOOGLE_ALLOWED_DOMAINS`, `CURSOR_API_KEY` if you use them.
4. In **Domains** add `wiki.example.com`, service `foliowiki`, port `4870`, HTTPS
   on. Point the DNS record at the server.
5. **Deploy**. Open the address; the first account is the administrator.

## Using the template

[`template.toml`](template.toml) is what Dokploy's template format
([Dokploy/templates](https://github.com/Dokploy/templates)) uses to generate the
domain, the password and the secret for you. To try a changed copy before
it reaches the catalog, use Dokploy's **Import** with the base64 of the compose and toml (the
templates repository's [CONTRIBUTING.md](https://github.com/Dokploy/templates/blob/main/CONTRIBUTING.md)
explains the preview that every pull request gets).

After importing, Dokploy creates the domain with HTTPS switched off. The
template sets `PUBLIC_URL` to `https://<domain>`, and Folio then marks the
session cookie `Secure`, so signing in works only once HTTPS is enabled for the
domain (**Domains** > edit > HTTPS on, Let's Encrypt). If you serve the domain
over plain http instead, change `PUBLIC_URL` in the **Environment** tab to the
`http://...` address you open and redeploy.

### Updating the catalog entry

The template was merged into the catalog on 2026-11-30
([Dokploy/templates#1412](https://github.com/Dokploy/templates/pull/1412)). To change it, open a pull request to the `canary` branch of
[Dokploy/templates](https://github.com/Dokploy/templates) with a folder
`blueprints/foliowiki/` containing `docker-compose.yml`, `template.toml`,
`meta.json` and `foliowiki.svg` from this directory. The folder name, the
`id` in `meta.json` and the main service name must all be `foliowiki`. Each
blueprint has its own `meta.json` (there is no shared one). Run
`node build-scripts/generate-meta.js --check` first, as their guide asks. The
image is pinned to a release (`v0.4.17`) and `meta.json` carries the same
version; bump both on every release.

## Update

In the service, change the image tag in the compose file (for example from
`v0.4.17` to a newer release), then deploy. The database migrates itself on
start. Dokploy can
schedule backups for its own database services; for the database inside this
Compose file, use the commands below.

## Backup

On the server, with the container names from `docker ps | grep folio`:

```bash
docker exec <postgres-container> pg_dump -U folio folio > folio-db.sql
docker exec <folio-container> tar czf - -C /app/data . > folio-data.tgz
```

## Limits

- One instance of the app (the disk is local).
- The template was tested on a local Dokploy v0.31.4 over plain http; the
  HTTPS and Let's Encrypt path has not been exercised.
