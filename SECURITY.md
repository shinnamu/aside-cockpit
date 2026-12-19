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
- **Loopback & HTTP authentication**: HTTP binds to `127.0.0.1` by default, checks `Host` against `ASIDE_COCKPIT_ALLOWED_HOSTS`, enforces constant-time Bearer token authentication (`ASIDE_COCKPIT_SECRET` >= 32 characters) in the `Authorization` header (never in URL paths), returns `404` on `/health` when `Tailscale-Funnel-Request` or `X-Forwarded-For` proxy headers are present, and caps request bodies at 256 KB. `--no-auth` is rejected unless `--bind` is a loopback address (`127.0.0.1`, `localhost`, `::1`, `[::1]`).
- **Opt-in OAuth 2.1 (PKCE + DCR)**: When `ASIDE_COCKPIT_OAUTH_ISSUER` is set, `--no-auth` is rejected, `ASIDE_COCKPIT_SECRET` (>= 32 characters) is required, and the issuer must use `https:` (or `http:` on loopback hosts only). Dynamic Client Registration (`POST /oauth/register`) validates `redirect_uris` strictly (`https:` or loopback `http:`, no fragments) and caps stored clients at 64. The consent endpoint (`GET`/`POST /oauth/authorize`) sets `Content-Security-Policy`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store`, never redirects on invalid `client_id` or `redirect_uri`, verifies `ASIDE_COCKPIT_SECRET` with `timingSafeEqual` and failure rate limiting (`429` after 10 failures in 15 minutes), requires PKCE `S256`, and issues single-use 120-second authorization codes. The token endpoint (`POST /oauth/token`) verifies PKCE `S256`, rotates refresh tokens, and persists only SHA-256 hashes of client secrets, access tokens, and refresh tokens atomically with mode `0600`.
- **Least-privilege memory access**: `memory_search` and `memory_read` are disabled by default (`ASIDE_COCKPIT_ALLOW_MEMORY=false`). When explicitly opted in (`ASIDE_COCKPIT_ALLOW_MEMORY=true`), `ASIDE_COCKPIT_MEMORY_DENY` defaults to a built-in sensitive-keyword denylist (`credentials`, `password`, `secret`, `token`, `tax`, `bank`, `iban`, `passport`, `visa`, `billing`, `invoice`, `payroll`, `finance`) unless overridden or explicitly cleared with `none`.
- **Tool surface allowlist (`ASIDE_COCKPIT_TOOLS`)**: Optional comma-separated allowlist restricting which MCP tools are registered (for example `memory_search,memory_read`). Unlisted tools are omitted from `tools/list` and `tools/call`, and an empty or unknown allowlist fails closed at startup.
- **Child process & disk hygiene**: Child `aside` processes strip `ASIDE_COCKPIT_*_{SECRET,TOKEN,KEY}` environment variables before spawning, and `inflight.json` stores only run metadata and SHA-256 prompt hashes.

## References

- [MCP Security Best Practices](https://modelcontextprotocol.io/specification/latest/basic/security_best_practices)
- [OWASP MCP Top 10](https://owasp.org/projects/mcp-top-10)
