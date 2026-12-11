# paseo-lark-inbox

Paseo plugin that connects local `LarkAgentX` (`~/.larkx/messages.db`) to Paseo's Mac / Mobile / Web app with a human-in-the-loop confirmation inbox and optional allowlist auto-reply.

## Features

- **Read-only SQLite bridge (`node:sqlite`)**: Polls `~/.larkx/messages.db` without write-lock contention, coexisting with external `lark listen` / `lark-relay` or auto-managing `lark listen` (`LARKX_AGENT_BACKEND=none`, `LARKX_MARK_READ=false` so unread badges stay untouched).
- **Debounce batching & anti-loop**: Groups consecutive messages per `(chat_id, anchor)` (`8s` quiet / `20s` max wait), skips system messages and bots by default, and prevents self-chat echo loops (`SELF_ECHO_WAIT = 3s` + `LARKX_AGENT=1`).
- **Hard security boundary**: Injects read-only tools (`lark_read_messages`, `lark_search_chats`, `lark_list_pending_drafts`) and `lark_upsert_draft` into the bound Paseo agent (`codex`, etc.). The agent cannot directly invoke `lark send`; sending only occurs after owner approval in the Paseo Inbox UI or when matching an explicit auto-reply allowlist.
- **Cross-device Paseo UI**: Sidebar badge, Inbox screen (`待确认 / 已发送 / 已忽略`), inline draft editor, AI rewrite feedback, push notifications (`server.notifications.send`), and full host settings screen.
