# Slack

Puts Slack messages meant for you in Muster's Inbox, and lets the agent search and read Slack while it works.

## Inbox

Every five minutes it checks:

- direct messages;
- @mentions of you in group DMs (or every message in them, if you choose);
- @mentions of you in channels, and replies in threads you started or wrote in.

Screenshots in a message come with it, so the agent sees them. Other files arrive as their names.

Slack search finds what's new, so each check costs a few searches plus one read per conversation or thread with something new, however many channels you're in. Search can lag a little behind a new message, so each check looks back an hour and skips what it has already seen. Read state mirrors Slack: a direct message you've read in Slack shows as read in Muster. The first check looks back two days; set it to 0 to start from the moment you switch Slack on. Muster then groups the messages into requests with your default model.

## Agent tools

All read-only:

- `slack_search`: keywords, ticket numbers or people, with Slack's search modifiers such as `from:@dana` or `in:#release`;
- `slack_recent_chats`: your latest direct and group DMs, optionally filtered by name;
- `slack_read_conversation`: a channel's or DM's recent messages, by id, `#channel-name` or a person's name;
- `slack_read_thread`: a thread and its replies, by ids or a Slack link.

## What it needs

The [Composio CLI](https://composio.dev) on the desktop, linked to your Slack account once with `composio link slack`. Muster calls Slack's Web API through it as you, so your Slack sign-in never passes through Muster. The connection needs Slack's search and history permissions, which Composio asks for when you link it. Some workspaces only allow new apps after an admin approves them.
