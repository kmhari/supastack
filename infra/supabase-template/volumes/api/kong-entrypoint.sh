#!/bin/bash
# Custom entrypoint for Kong that builds Lua expressions for request-transformer
# and performs environment variable substitution in the declarative config.

# Build Lua expressions for translating opaque API keys to asymmetric JWTs.
# When opaque keys are not configured (empty env vars), expressions fall through
# to legacy-only behavior - just passing apikey as-is.
#
# Full expression logic (when opaque keys are configured):
#   1. If Authorization header exists and is NOT an sb_ key -> pass through (user session JWT)
#   2. If apikey matches secret key -> set service_role asymmetric JWT internal "API key"
#   3. If apikey matches publishable key -> set anon asymmetric JWT internal "API key"
#   4. Fallback: pass apikey as-is (legacy HS256 JWT)

if [ -n "$SERVICE_ROLE_KEY_ASYMMETRIC" ] && [ -n "$ANON_KEY_ASYMMETRIC" ]; then
    # supastack: any number of opaque keys. key-auth has already matched the
    # apikey to a consumer (anon or service_role) and set X-Consumer-Username,
    # so the expressions key off the consumer, not off each key value: adding a
    # key is one more credential line in kong.yml. Only sb_ apikeys are
    # translated; legacy JWT apikeys keep their pass-through behaviour.
    export LUA_AUTH_EXPR="\$((headers.authorization ~= nil and headers.authorization:sub(1, 10) ~= 'Bearer sb_' and headers.authorization) or (headers.apikey ~= nil and headers.apikey:sub(1, 3) == 'sb_' and headers['x-consumer-username'] == 'service_role' and 'Bearer $SERVICE_ROLE_KEY_ASYMMETRIC') or (headers.apikey ~= nil and headers.apikey:sub(1, 3) == 'sb_' and headers['x-consumer-username'] == 'anon' and 'Bearer $ANON_KEY_ASYMMETRIC') or headers.apikey)"

    # Realtime WebSocket: reads from query_params.apikey (supabase-js sends apikey
    # via query string), outputs to x-api-key header which Realtime checks first.
    export LUA_RT_WS_EXPR="\$((query_params.apikey ~= nil and query_params.apikey:sub(1, 3) == 'sb_' and headers['x-consumer-username'] == 'service_role' and '$SERVICE_ROLE_KEY_ASYMMETRIC') or (query_params.apikey ~= nil and query_params.apikey:sub(1, 3) == 'sb_' and headers['x-consumer-username'] == 'anon' and '$ANON_KEY_ASYMMETRIC') or query_params.apikey)"

    # Functions: the internal JWT as a raw `sb-api-key` header (no Bearer),
    # Authorization untouched; nil (stripped by the route) when nothing matches.
    export LUA_FUNCTIONS_EXPR="\$((headers.apikey ~= nil and headers.apikey:sub(1, 3) == 'sb_' and headers['x-consumer-username'] == 'service_role' and '$SERVICE_ROLE_KEY_ASYMMETRIC') or (headers.apikey ~= nil and headers.apikey:sub(1, 3) == 'sb_' and headers['x-consumer-username'] == 'anon' and '$ANON_KEY_ASYMMETRIC') or nil)"
else
    # Legacy API keys, not sb_ API keys -> pass apikey through unchanged
    export LUA_AUTH_EXPR="\$((headers.authorization ~= nil and headers.authorization:sub(1, 10) ~= 'Bearer sb_' and headers.authorization) or headers.apikey)"
    export LUA_RT_WS_EXPR="\$(query_params.apikey)"
    export LUA_FUNCTIONS_EXPR="\$(nil)"
fi

# Substitute environment variables in the Kong declarative config.
# Uses awk instead of eval/echo to preserve YAML quoting (eval strips double
# quotes, breaking "Header: value" patterns that YAML parses as mappings).
awk '{
  result = ""
  rest = $0
  while (match(rest, /\$[A-Za-z_][A-Za-z_0-9]*/)) {
    varname = substr(rest, RSTART + 1, RLENGTH - 1)
    if (varname in ENVIRON) {
      result = result substr(rest, 1, RSTART - 1) ENVIRON[varname]
    } else {
      result = result substr(rest, 1, RSTART + RLENGTH - 1)
    }
    rest = substr(rest, RSTART + RLENGTH)
  }
  print result rest
}' /home/kong/temp.yml > "$KONG_DECLARATIVE_CONFIG"

# Remove empty key-auth credentials (unconfigured opaque keys)
sed -i '/^[[:space:]]*- key:[[:space:]]*$/d' "$KONG_DECLARATIVE_CONFIG"

# supastack: `kong-entrypoint.sh render` re-renders the config for a running
# Kong (followed by `kong config parse` and `kong reload`) without starting it.
[ "$1" = "render" ] && exit 0
exec /entrypoint.sh kong docker-start
