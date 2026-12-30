# Access control: org roles and installation admins

Who may do what on a supastack deployment. Roles are the four Supabase ones:
Owner, Administrator, Developer, Read-only. The full action-by-tier matrix is
`packages/shared/src/rbac.ts`.

## A role counts only in its own org

A user's role is held **per organization**. Every project action checks the
caller's role in the org that owns the project — being Owner of one org gives
nothing in another. Anyone can create an org and become its Owner, so that
role says nothing about other orgs.

| Caller                                     | Answer                                                                                                                                              |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Member of the owning org, tier high enough | allowed                                                                                                                                             |
| Member of the owning org, tier too low     | 403                                                                                                                                                 |
| Not a member of the owning org             | 403 on `/api/v1` and most `/platform` routes; 404 on `/v1` (upstream shape) and on routes that look the project up through the caller's memberships |
| Not signed in                              | 401                                                                                                                                                 |

`GET /api/v1/instances` lists only the projects of the caller's own orgs.

Some tiers worth knowing:

- **Read-only** can read projects, backups, config and secrets names, and run
  GraphQL queries.
- **Developer** is needed to rename a project, change its settings or storage
  config, create/restore backups, set secrets, reset the Postgres password,
  enable Vault or database webhooks, re-register the pooler tenant, read
  `logs.all`, and send a GraphQL **mutation**. A GraphQL body that can't be
  read as a plain query (a batch, no `query` string) counts as a mutation.
- **Administrator** manages members and org settings.
- **Owner** is the only role that can grant the Owner role, change an Owner's
  role, remove an Owner, or cancel an invitation for the Owner role (same rule
  Studio applies in its Team settings).

Project-scoped roles (Studio's `role_scoped_projects`) are not supported:
the entitlement is off, so Studio hides the project picker, and an invite or
role change that sends a non-empty `role_scoped_projects` gets a 400.

Member invites, role changes, removals and org creation are written to the
org's audit log (`/platform/organizations/:slug/audit`).

## Installation admins

Installation-wide settings belong to the **installation org** — the org
first-time setup created (stored in `setup_state.installation_org_id`). Only
its **Owners and Administrators** are installation admins. Owning any other
org does not make you one.

Installation admins only:

- the admin console at `https://<apex>/admin` (all `/api/v1/admin/*` routes)
- the backup store and installation settings (`GET`/`PATCH /api/v1/org`,
  `PUT /api/v1/org/backup-store`)
- apex certificate recheck/issue (`POST /api/v1/apex/recheck`, `/apex/issue`)
  and the wildcard certificate (`/api/v1/wildcard-certs/*`)
- the pooler reconciler run and pooler status (`/api/v1/pooler/reconciler/run`,
  `/api/v1/pooler/status`)
- the installation-wide audit log `GET /api/v1/audit` (each org's own audit
  log stays open to its members at `/platform/organizations/:slug/audit`)

`GET /api/v1/apex` stays open to any signed-in user (the docs pages need the
domain). `GET /api/v1/auth/me` returns `installationAdmin: true|false`; the
web console uses it to decide whether to show the admin console.

The installation org cannot be deleted (409). Upgrading an existing install
fills `installation_org_id` from the org named by the setup audit row, else the
oldest org (migration `0032_installation_org.sql`). To check or change it:

```sql
SELECT installation_org_id FROM setup_state WHERE id = 1;
UPDATE setup_state SET installation_org_id = '<org id>' WHERE id = 1;
```

If it is empty, nobody passes the installation check until it is set.

## Personal access tokens

A request authenticated by a personal access token (`sbp_…`) cannot create
another token (403). Create tokens from a signed-in dashboard session:
Studio's Access Tokens page, `supabase login`, or `/api/v1/cli/mint-token`
from the web console. Existing tokens keep working for everything else.

Backup download links are signed for one project and one backup; a link
can't be reused with another project's ref.

## Scoped access tokens

Studio's Access Tokens page (Account → Access Tokens) creates **scoped**
tokens: you pick the permissions, and optionally the organizations or projects
the token may touch. A token made the old way ("legacy" in Studio, or by
`supabase login`) still has everything its user has.

A scoped token starts with `sbp_fc`. Use it like any token:
`SUPABASE_ACCESS_TOKEN=sbp_fc… supabase …`, `supabase login --token`, or
`Authorization: Bearer sbp_fc…` against the Management API.

What a scoped token can do:

| Request                                                  | Answer                                     |
| -------------------------------------------------------- | ------------------------------------------ |
| `/v1` or `/v2` route, token holds the route's permission | allowed, if the user's role also allows it |
| `/v1` or `/v2` route, permission missing                 | 403, naming the permission                 |
| A project outside the token's organizations/projects     | 404, same as an unknown project            |
| A route with no permission mapping                       | 403                                        |
| Anything under `/platform` or `/api/v1` (the dashboard)  | 403                                        |

- Every request checks **both** the token's limits and its user's current role
  in the project's org. A token never has more than its user; when the user
  loses access, so does the token.
- The route-to-permission map is upstream's
  (`apps/api/src/services/fga-requirements.ts`). Routes upstream gives no
  permission (for example `GET /v1/profile`) are closed to scoped tokens.
  `GET /api/v1-json` and `GET /api/v2-json` on the api list the routes a scoped
  token can reach and the permission each needs; Studio's form reads them.
- SQL through `POST /v1/projects/<ref>/database/query` runs read-only unless
  the token holds **Database** read-write.
- Expiry: the time picked in the form, capped at `PAT_ABSOLUTE_MAX_DAYS`
  (365); with none given, `PAT_STUDIO_MAX_DAYS` (90).
- A token can name only organizations and projects its creator belongs to.
- The hosted MCP server (`mcp.<apex>/mcp`) signs users in through the browser
  and does not take access tokens, so a scoped token is not used there.
  Studio's form lists no MCP tools per permission for that reason.
