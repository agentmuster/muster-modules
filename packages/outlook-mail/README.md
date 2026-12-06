# Outlook mail

Puts email people send you in Muster's Inbox, and lets the agent search and read your mail.

## Inbox

Every five minutes it reads new mail in your Focused inbox, or in Focused and Other if you choose. It leaves out:

- newsletters, mailing lists and marketing, which their senders mark with a `List-Unsubscribe` or `Precedence: bulk` header;
- automatic replies, such as out-of-office notes;
- mail you sent;
- senders and domains you list under **Skip mail from**, such as your bank's alerts.

A reply comes with the earlier messages in its conversation, your replies included, so triage reads the whole thread rather than one message. Messages in the same conversation are grouped, and a follow-up goes to the request and thread already working on it.

Attached screenshots and large inline pictures come with the message, so the agent sees them. Small inline pictures, usually signature logos, are left out. Other attachments are listed by name. The first check looks back two days.

## Agent tools

Both read-only:

- `outlook_search`: keywords, ticket numbers or people, across your mailbox;
- `outlook_read_conversation`: a whole conversation, oldest first.

## What it needs

The [Composio CLI](https://composio.dev) on the desktop, linked to your Microsoft 365 account once with `composio link outlook`. Muster calls Microsoft Graph through it, so your mail sign-in never passes through Muster. The Teams connection can't be reused: Microsoft gives it chat permissions only.
