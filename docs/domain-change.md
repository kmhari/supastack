# Changing the apex domain

Moving a running install from one apex to another (`old.example` → `new.example`).
Projects, users and data stay; only the hostnames change. Expect a few minutes
where the dashboard and the pooler are unreachable.

The apex is read from `SUPASTACK_APEX` in `infra/.env`. It is not stored in the
control database, but four things are derived from it and do not follow a change
on their own: the wildcard certificate, each project's public URLs, each
project's database-host certificate, and the certificate the direct-Postgres
proxy holds in memory.

## Before you start

- DNS for the new apex: `A new.example` and `A *.new.example` → the host's IP.
  The wildcard also covers `db.<ref>.new.example`.
- An admin API token (`$PAT`).
- Run every `curl` below on the host: the api listens on `127.0.0.1:3001`, so
  the steps do not depend on which domain currently has a valid certificate.

## Steps

1. Retire the old wildcard certificate, **while the old apex is still set**:

   ```bash
   curl -X DELETE -H "Authorization: Bearer $PAT" http://127.0.0.1:3001/api/v1/wildcard-certs
   ```

   Skipping this leaves two `issued` rows after step 3, and Caddy may load the
   old one.

2. Switch the apex and recreate the control plane:

   ```bash
   cd /opt/supastack/infra
   cp -p .env .env.bak-apex
   sed -i 's/^SUPASTACK_APEX=.*/SUPASTACK_APEX=new.example/' .env
   docker compose up -d
   ```

   The pooler (`supavisor`) restarts in a loop until a certificate file exists
   for the new apex; it settles once the api has booted.

3. Issue the wildcard certificate for the new apex ([wildcard-tls.md](./wildcard-tls.md)
   has the registrar details):

   ```bash
   curl -X POST -H "Authorization: Bearer $PAT" http://127.0.0.1:3001/api/v1/wildcard-certs/initiate
   # add both returned values as TXT records on _acme-challenge.new.example, wait for DNS
   curl -X POST -H "Authorization: Bearer $PAT" http://127.0.0.1:3001/api/v1/wildcard-certs/verify
   ```

4. Move each project's public URLs. For every `<ref>` in `/var/supastack/instances/`:

   ```bash
   d=/var/supastack/instances/<ref>
   cp -p $d/.env $d/.env.bak-apex && cp -p $d/.env.operator $d/.env.operator.bak-apex
   sed -i 's/old\.example/new.example/g' $d/.env $d/.env.operator
   docker compose -p supastack-<ref> --project-directory $d -f $d/docker-compose.yml up -d
   ```

   This changes `SUPABASE_PUBLIC_URL`, `API_EXTERNAL_URL`, `SITE_URL` and
   `GOTRUE_SITE_URL`, and recreates the four services that read them (auth,
   storage, functions, studio). Always pass `-p supastack-<ref>`.

5. Issue the database-host certificate for each project (`db.<ref>.new.example`).
   The endpoint is internal, so call it from the worker container:

   ```bash
   docker exec supastack-worker-1 node -e "fetch('http://api:3001/internal/pg-edge-cert/issue',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({ref:'<ref>'})}).then(r=>r.text()).then(console.log)"
   ```

6. Restart the api, so the direct-Postgres proxy drops the placeholder
   certificate it loaded in step 2:

   ```bash
   docker compose restart api
   ```

## Check

```bash
curl -sI https://new.example/dashboard/sign-in | head -1            # 200
curl -s -o /dev/null -w '%{http_code}\n' https://<ref>.new.example/auth/v1/health   # 401 (needs an apikey)
echo | openssl s_client -starttls postgres -connect db.<ref>.new.example:5432 \
  -servername db.<ref>.new.example 2>/dev/null | openssl x509 -noout -subject     # CN=db.<ref>.new.example
psql "host=pooler.new.example port=6543 user=postgres.<ref> dbname=postgres sslmode=require" -c 'select 1'
```

## What changes for users

- Everyone signs in again: the dashboard session and Studio's feature-preview
  choices are stored per browser origin.
- Every client must switch to the new URLs: `https://<ref>.new.example`,
  `db.<ref>.new.example:5432`, `pooler.new.example:6543`, `api.new.example`,
  `mcp.new.example`. API keys and database passwords do not change.
- OAuth callback URLs registered at an external provider (Google, GitHub, …)
  still name the old apex until someone edits them there. Step 4 rewrites the
  ones stored in the project itself.

## Known gaps

- The old apex stops working at step 2. There is no period where both answer.
- Pooler tenant rows keep `sni_hostname = pooler.old.example`. Connections work,
  because the tenant is picked from the user name (`postgres.<ref>`).
- Rows for the old apex stay in `wildcard_certs` (disabled) and `pg_edge_certs`.

To go back, restore the `.bak-apex` files and repeat steps 2–6 for the old apex.
