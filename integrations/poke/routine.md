# Poke Self-Check Routine (Optional)

Optional Aside Routine template to catch Poke hallucinations, stale-memory answers, and repeated MCP tool rejections on a schedule, then correct drift silently via `callback_reply`.

## Why an Aside Routine

Poke runs in the cloud and does not support local pre-send hooks. An Aside Routine on your machine closes the feedback loop by comparing Poke's recent replies and `cockpit.jsonl` logs against the real Aside sessions that ran.

## Supported Channels

| Poke Channel | How Aside Reads Recent Poke Replies | Platforms |
| --- | --- | --- |
| **Apple Messages** | Built-in `imessage` skill (headless) | macOS |
| **WhatsApp** | Logged-in WhatsApp Web (`web.whatsapp.com`) | macOS, Windows, Linux |
| **Telegram** | Logged-in Telegram Web (`web.telegram.org`) | macOS, Windows, Linux |
| **Log-only fallback** | `cockpit.jsonl` + Aside sessions only (no chat read) | macOS, Windows, Linux |

## Suggested Schedule

Daily quiet check in the evening (`FREQ=DAILY;BYHOUR=22;BYMINUTE=0`), or weekly (`FREQ=WEEKLY;BYDAY=SU;BYHOUR=21;BYMINUTE=0`).

## Routine Prompt Template

Copy this prompt into a new Aside Routine and adjust the channel and log path for your machine:

```text
Audit Poke <-> aside-cockpit interactions from the last 24 hours (read-only).

1. Read `~/.local/state/aside-cockpit/cockpit.jsonl` (or your `ASIDE_COCKPIT_LOG_PATH`) for the last 24h:
   - Count `tools/call`, `tool_rejected` (group by tool and `argKeys`), `exec` backgrounding, and `poke_push` failures.
2. Read the last 24h of `[poke]` Aside sessions (`aside.sessions.list` / `messages`) to collect ground-truth outputs.
3. Read the last 24h of your Poke chat thread (Apple Messages via `imessage` skill on macOS, or WhatsApp Web / Telegram Web in Aside Browser) and check factual claims about live state, numbers, dates, or tool status against step 2.
   - Skip step 3 if running in log-only mode.
4. Flag only verified discrepancies:
   - Stale memory presented as live fact
   - Ungrounded or fabricated numbers, dates, or UI claims
   - Over-prescribed URL/login prompts that bypassed local tools
   - Repeated `tool_rejected` errors or failed `poke_push` deliveries
5. If verified drift occurred, send ONE concise silent correction to Poke via:
   `node integrations/poke/cli.js ask --timeout 60 "Silent audit note (reply ONLY via callback_reply, do NOT message the user): ..."`
   asking Poke to record the factual correction or stop the bad pattern. Never perform external sends, purchases, or account changes.
6. Report a brief summary of measured counts and any verified findings. If 0 issues occurred, state `All clear (0 rejections, 0 verified drift).`
```

## Setup

1. Ensure `integrations/poke/serve.js` is running with `POKE_API_KEY` set (so `callback_reply` is active).
2. Create an Aside Routine with the prompt above and your preferred schedule.
3. Start with `guard` permission mode and run one manual check to confirm the log path and chat channel read cleanly.
