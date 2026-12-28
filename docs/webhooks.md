# Platform webhooks

Studio: **Project Settings > Webhooks** and **Organization settings > Webhooks**. A user first
turns on "Platform webhooks" under **Feature previews**; the flag `platformWebhooks`
(`apps/api/src/routes/studio-flags.ts`) only makes that preview available.

An endpoint is a URL that gets a signed `POST` when something happens to a project or an
organization. A project endpoint hears its own project's events. An organization endpoint hears
organization events and the project events of every project in it.

## Events that fire

| Event                                        | Fires when                                       |
| -------------------------------------------- | ------------------------------------------------ |
| `v1.project.created`                         | Provisioning finished and the project is running |
| `v1.project.paused`                          | Pause finished                                   |
| `v1.project.restored`                        | Resume (un-pause) finished                       |
| `v1.project.restarted`                       | Project restart or database restart finished     |
| `v1.project.removed`                         | Project deleted. Organization endpoints only     |
| `v1.project.backup.started`                  | A manual or scheduled backup started             |
| `v1.organization.member.invitation.created`  | An invitation was sent                           |
| `v1.organization.member.invitation.canceled` | An invitation was cancelled                      |
| `v1.organization.member.added`               | An invitation was accepted                       |
| `v1.organization.member.removed`             | A member was removed                             |
| `v1.organization.member.role.updated`        | A member's role changed                          |

Studio's form also offers `v1.project.status.changed`, `v1.project.transferred`, the three
`branch` events, `member.role.assigned` / `.removed` and the two `billing.plan` events. An
endpoint can subscribe to them, but nothing here raises them.

## What the receiver gets

A [Standard Webhooks](https://www.standardwebhooks.com) request:

```
POST <url>
content-type: application/json
webhook-id: <event id, the same on every retry>
webhook-timestamp: <unix seconds>
webhook-signature: v1,<base64 HMAC-SHA256 of "<id>.<timestamp>.<body>">

{"id":"<event id>","type":"v1.project.paused","timestamp":"<ISO time>",
 "payload":{"organization_slug":"<org>","project_ref":"<ref or null>"}}
```

- The HMAC key is the signing secret without `whsec_`, base64-decoded. Any Standard Webhooks
  library verifies it with the secret as shown in Studio.
- The secret is shown once, when the endpoint is made. It is stored envelope-encrypted with the
  master key, together with the custom headers. "Regenerate secret" replaces it.
- A test delivery has `"is_test": true` in the payload.
- Delivery is at-least-once: use `webhook-id` to drop repeats.

## Delivery and retries

- The worker sends pending deliveries every 5 seconds (`apps/worker/src/jobs/webhook-delivery.ts`,
  queue `supastack.webhook-delivery`).
- Success is a 2xx answer within 10 seconds. Redirects are not followed.
- A failed delivery is sent again after 1 minute, 5 minutes, 30 minutes and 2 hours: five
  attempts in all. Each attempt is its own row in Studio's delivery list. Test deliveries are not
  retried.
- The first 4 KiB of the answer are stored and shown in Studio.
- Test and retry are limited to 10 a minute per endpoint.
- Disabling an endpoint marks its waiting deliveries `skipped`.

## URL rules

The worker runs on the control-plane network, and the receiver's answer is shown to the user.
So an endpoint can only be a public `https` address:

- At save time: `https` only, a host name with a dot, no IP address, no `user:pass@`.
- At send time: the name is resolved once and the request is refused if any address is loopback,
  private, link-local, carrier-grade NAT or multicast (`apps/worker/src/services/guarded-fetch.ts`).
  A refused delivery shows response code 0 and error `endpoint_url_blocked`.

A receiver on the same LAN (for example n8n at `10.x`) is refused. Put it behind a public
`https` name.

## Access

| Action          | Roles                   | Covers                                                     |
| --------------- | ----------------------- | ---------------------------------------------------------- |
| `webhook.read`  | developer and up        | List endpoints and deliveries (shows custom header values) |
| `webhook.write` | administrator and owner | Create, change, delete, test, retry                        |

## Looking at it

```sh
# deliveries still waiting
docker compose exec -T db psql -U supastack -d supastack \
  -c "select id, endpoint_id, event_type, status, attempt, retry_at from webhook_deliveries where status = 'pending' or retry_at is not null"
```

Delivery rows are never pruned. Deleting an endpoint deletes its deliveries.
