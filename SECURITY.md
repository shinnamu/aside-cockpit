# Security Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.1.x` | Yes |
| `< 0.1.0` | No |

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities.

Report vulnerabilities privately through GitHub Security Advisories (`Security` -> `Advisories` -> `Report a vulnerability` on this repository). Include affected version(s), reproduction steps, and potential impact.

## Security Model

`aside-cockpit` is an unofficial, self-hosted personal bridge built on top of the official `aside` CLI. It is intended strictly for your own machine and your own Aside account, not for multi-user hosting.

Default hardening controls:

- **Permission guard**: Execution defaults to `ASIDE_COCKPIT_PERMISSION=guard`, requiring explicit approval inside Aside before out-of-workspace writes.
- **Loopback, HTTP authentication & Origin checks**: HTTP binds to `127.0.0.1` by default. Both CLI entrypoints and library `startHttp` enforce identical startup invariants: unless `--no-auth` is set on a loopback bind (`127.0.0.1`, `localhost`, `::1`, `[::1]`), `ASIDE_COCKPIT_SECRET` (>= 32 characters) is mandatory and verified in constant time via the `Authorization` header (never in URL paths). Requests must match `ASIDE_COCKPIT_ALLOWED_HOSTS` (failing closed with `403` if empty). On MCP routes (`POST`, `GET`, `DELETE`), any present `Origin` header must match `ASIDE_COCKPIT_ALLOWED_HOSTS` or the configured `ASIDE_COCKPIT_OAUTH_ISSUER` origin (`403` otherwise). `/health` returns `404` when `Tailscale-Funnel-Request` or `X-Forwarded-For` proxy headers are present, and request bodies are capped at 256 KB.
- **Opt-in OAuth 2.1 (PKCE + DCR)**: When `ASIDE_COCKPIT_OAUTH_ISSUER` is set, `--no-auth` is rejected, `ASIDE_COCKPIT_SECRET` (>= 32 characters) is required, and the issuer must use `https:` (or `http:` on loopback hosts only). Wildcard CORS (`Access-Control-Allow-Origin: *`) is limited strictly to public discovery metadata (`/.well-known/*`); registration, token, and MCP endpoints echo an allowed `Origin` only when matched. Dynamic Client Registration (`POST /oauth/register`) intentionally defaults omitted `token_endpoint_auth_method` to `none` to remain compatible with public PKCE `S256` MCP clients (such as ChatGPT, Claude, and Gemini) that omit the field, validates `redirect_uris` strictly (`https:` or loopback `http:`, no fragments), and caps stored clients at 64. The consent endpoint (`GET`/`POST /oauth/authorize`) sets `Content-Security-Policy`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store`, never redirects on invalid `client_id` or `redirect_uri`, verifies `ASIDE_COCKPIT_SECRET` with `timingSafeEqual` and failure rate limiting (`429` after 10 failures in 15 minutes), requires PKCE `S256`, and issues single-use 120-second authorization codes. The token endpoint (`POST /oauth/token`) verifies PKCE `S256`, rotates refresh tokens, revokes the token family's refresh capability with a sanitized `oauth_refresh_reuse_detected` warning if a rotated refresh token is replayed, purges expired tokens before evicting active tokens at the 128-token cap (logging sanitized `oauth_tokens_evicted`), and persists only SHA-256 hashes of client secrets, access tokens, and refresh tokens atomically with mode `0600`.
- **Least-privilege memory access**: `memory_search` and `memory_read` are disabled by default (`ASIDE_COCKPIT_ALLOW_MEMORY=false`). When explicitly opted in (`ASIDE_COCKPIT_ALLOW_MEMORY=true`), `ASIDE_COCKPIT_MEMORY_DENY` defaults to a built-in sensitive-keyword denylist (`credentials`, `password`, `secret`, `token`, `tax`, `bank`, `iban`, `passport`, `visa`, `billing`, `invoice`, `payroll`, `finance`) unless overridden or explicitly cleared with `none`. Single-word patterns match exact path/stem tokens (for example, `tax` blocks `tax-2026.md` and `tax/notes.md`, while `taxes.md` does not match `tax` unless `taxes` is listed). Whenever `ASIDE_COCKPIT_MEMORY_DENY` is active, any `memory_search` hit lacking a verifiable non-empty path is dropped.
- **Tool surface allowlist & session ownership (`ASIDE_COCKPIT_TOOLS`, `ASIDE_COCKPIT_SESSION_SCOPE`)**: `ASIDE_COCKPIT_TOOLS` restricts which MCP tools are registered and fails closed if empty or unknown. Restricting tools alone does not isolate sessions; set `ASIDE_COCKPIT_SESSION_SCOPE=owned` with a dedicated `ASIDE_COCKPIT_STATE_DIR` to fail-closed restrict session listing, inspection, resumption, and stopping to sessions created by that bridge (`session-owners.json`).
- **Child process, output redaction & disk hygiene**: Child `aside` processes inherit only a minimal allowlist of runtime environment variables (`PATH`, `HOME`, `USER`, `LOGNAME`, `USERPROFILE`, `SystemRoot`, `TMPDIR`, `TEMP`, `TMP`, `LANG`, `LC_ALL`, `SHELL`, `TERM`, `NO_COLOR`, `XDG_*`, `ASIDE_HOME`) with bounded `stderr` line buffering; arbitrary API keys and secrets are never inherited. Shared redaction (`redactPublicOutput`) masks Bearer/Basic tokens, common API key/JWT prefixes, credentialed URLs, secret key-value assignments, and local user paths across tool errors, progress notifications, `inflight.json` `last_error`, structured logs (including nested keys past depth 4), and Poke/Pally outbound summaries. `inflight.json` stores run metadata, SHA-256 prompt hashes, and sanitized error messages/codes, never raw prompts or answers.

## References

- [MCP Security Best Practices](https://modelcontextprotocol.io/specification/latest/basic/security_best_practices)
- [OWASP MCP Top 10](https://owasp.org/projects/mcp-top-10)
