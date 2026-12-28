# Dashboard two-factor sign-in

Operators can add a second factor to their dashboard account under **Account > Security**:
an authenticator app (TOTP) and, once that is verified, a set of one-time **recovery codes**.
Both are served by the control-plane GoTrue (`auth` in `infra/docker-compose.yml`).

## What is enforced

- An operator with a verified factor signs in with their password, then the code. Until the
  second step is done the session is `aal1`.
- The api refuses an `aal1` session of an operator who has a verified factor (401), so the
  second factor is not only a Studio redirect (`apps/api/src/plugins/auth.ts`).
- Operators with no factor are not affected.
- **Personal access tokens and OAuth (MCP) tokens are not second-factor credentials.** A token
  made before or after enrolling keeps working without a code. Revoke tokens you no longer need.

## Recovery codes

- GoTrue hands out 10 codes of 16 characters. Each works once, in place of the authenticator
  code on the sign-in screen ("Use a recovery code").
- They can only be created or replaced from a session that passed the second factor, and only
  while another verified factor exists.
- Five wrong codes lock recovery-code sign-in for 15 minutes.
- Switched on by `GOTRUE_MFA_RECOVERY_CODES_ENROLL_ENABLED` and
  `GOTRUE_MFA_RECOVERY_CODES_VERIFY_ENABLED` in `infra/docker-compose.yml`, and by the
  `enableAuthRecoveryCodes` flag in `apps/api/src/routes/studio-flags.ts`.

An install that predates this picks the settings up when the `auth` container is recreated:

```sh
cd /opt/supastack/infra && docker compose up -d auth
```

## An operator lost the authenticator and the codes

Someone with shell access to the host removes that operator's factors. They then sign in with
the password alone and can enroll again.

```sh
cd /opt/supastack/infra
docker compose exec db psql -U supastack -d supastack -c \
  "delete from auth.mfa_factors
    where user_id = (select id from auth.users where email = '<operator email>')"
```

Deleting the factor rows also deletes the operator's recovery codes (foreign-key cascade).
This is the only way around the second factor, which is why it needs the host.
