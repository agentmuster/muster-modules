# Fathom

Puts your [Fathom](https://fathom.video) meetings in Muster's Inbox, and lets the agent read their summaries and transcripts.

## Inbox

Every fifteen minutes it looks for meetings Fathom has finished: the summary and action items are written. A meeting goes in when you were invited to it, recorded it, or were assigned one of its action items. Meetings your team shares that you had no part in stay out.

Each item lists your open action items first, then everyone else's with who has them, then Fathom's summary and the invite list. Triage reads it like any other message, so "have Ram build two automations", assigned to someone else, can still become your request. A meeting Fathom hasn't summarized within a day goes in with what Fathom has. The first check looks back two days.

## Agent tools

Both read-only:

- `fathom_list_meetings`: your recent meetings, filtered by title or attendee, with ids;
- `fathom_read_meeting`: a meeting's summary, and its transcript if asked.

## What it needs

A Fathom API key, made in Fathom under **Settings → API Access** and pasted into the module's settings in Muster, plus the email you use in Fathom. The key sees only meetings you recorded or that were shared with you or your team.
