# Poke Self-Check Routine (Optional)

Optional Aside Routine template to catch Poke hallucinations, stale-memory answers, and repeated MCP tool rejections on a schedule, then correct drift silently via `callback_reply`.

## Why an Aside Routine

Poke runs in the cloud and does not support local pre-send hooks. An Aside Routine on your machine closes the feedback loop by comparing Poke's recent replies and `cockpit.jsonl` logs against the real Aside sessions that ran.

## Supported Channels

Official Poke channels are Apple Messages, WhatsApp, Telegram, and RCS:

| Poke Channel | How Aside Reads Recent Poke Replies | Platforms | Verification |
| --- | --- | --- | --- |
| **Apple Messages** | Built-in `imessage` skill (headless) | macOS | **Verified** |
| **Log-only fallback** | `cockpit.jsonl` + `alerts.jsonl` + Aside sessions only (no chat read) | macOS, Windows, Linux | **Verified** |
| **WhatsApp / Telegram** | Logged-in WhatsApp Web (`web.whatsapp.com`) / Telegram Web (`web.telegram.org`) in Aside Browser | macOS, Windows, Linux | **Experimental (untested)** |
| **RCS** | No desktop read path; use log-only mode | macOS, Windows, Linux | **Log-only** |

## Suggested Schedule

Daily quiet check in the evening (`FREQ=DAILY;BYHOUR=22;BYMINUTE=0`), or weekly (`FREQ=WEEKLY;BYDAY=SU;BYHOUR=21;BYMINUTE=0`).

## Routine Prompt Template

Copy this prompt into a new Aside Routine and adjust the channel, `/path/to/aside-cockpit`, and log paths for your machine:

```text
Audit Poke <-> aside-cockpit interactions from the last 24 hours (read-only).

1. Run deterministic counters first from `~/.local/state/aside-cockpit/cockpit.jsonl` and `~/.local/state/aside-cockpit/alerts.jsonl` (or your `ASIDE_COCKPIT_LOG_PATH` / `ASIDE_COCKPIT_ALERTS_PATH`) for the last 24h:
   - Count `tools/call`, `tool_rejected` (group by tool and `argKeys`), `exec` backgrounding, and `poke_push` failures.
2. Read the last 24h of `[poke]` Aside sessions (`aside.sessions.list` / `messages`, filtering titles prefixed with `[poke]` or matching `session_id`s from `cockpit.jsonl`) to collect ground-truth outputs.
3. Read the last 24h of your Poke chat thread (Apple Messages via `imessage` skill on macOS, or experimental WhatsApp Web / Telegram Web in Aside Browser) and check factual claims about live state, numbers, dates, or tool status against step 2.
   - Skip step 3 in log-only mode (including RCS).
4. Flag only deterministic contradictions backed by step 1–2 evidence:
   - Stale memory presented as live fact
   - Ungrounded or fabricated numbers, dates, or UI claims
   - Over-prescribed URL/login prompts that bypassed local tools
   - Repeated `tool_rejected` errors (>=2) or failed `poke_push` deliveries
   - If evidence is incomplete or ambiguous, mark `Unknown` and stay silent (do not guess or critique style).
5. Guardrails (black-box memory has no git revert): never perform external sends, purchases, deletions, or account changes, and never push broad persona or policy rewrites. If verified drift occurred, send at most ONE narrow factual or tool-arg correction citing the exact Poke claim and ground-truth `session_id` (or log event) via:
   `node /path/to/aside-cockpit/integrations/poke/cli.ts ask --timeout 60 "<exact claim vs ground-truth session_id + single factual/arg delta>"`
   (read `POKE_API_KEY` from the environment or OS keychain; never paste keys into the prompt. `cli.ts ask` already wraps `[aside] [callback]` and the silent-reply instruction).
6. Record every sent `callback_reply` in your routine ledger (`date | trigger | session_id | summary | next-run rejection/drift delta`) and check whether prior corrections improved rates before repeating. If 0 issues occurred, state `All clear (0 rejections, 0 verified drift).`
```

## Setup

1. Ensure `/path/to/aside-cockpit/integrations/poke/serve.ts` is running with `POKE_API_KEY` set (so `callback_reply` is active).
2. Create an Aside Routine with the prompt above, your `/path/to/aside-cockpit`, and your preferred schedule.
3. Start with `guard` permission mode and run one manual check to confirm the log paths and chat channel read cleanly.
