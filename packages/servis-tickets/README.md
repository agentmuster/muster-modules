# Servis.ai tickets

For Servis.ai staff: puts support tickets assigned to you in Muster's Inbox, and lets the agent read a ticket with its notes.

## Inbox

Every five minutes it checks the tickets assigned to you, latest activity first, and brings in:

- a ticket newly assigned to you, with its description and screenshots;
- new notes on your tickets, except from the people you list under **Skip notes by**, such as a bot.

Each ticket is its own conversation, so a note joins the request already working on that ticket, and threads working on it show the ticket number on their card. The first check looks back two days.

To watch someone else's tickets instead, put their Servis.ai user ID under **Watch tickets assigned to**.

## Agent tool

`servis_read_ticket` reads a ticket by number (`TIC400123` or `400123`) or UUID: its status, priority, assignee, description and every note, oldest first, with links to their screenshots. It only reads.

## What it needs

Muster's Servis.ai API client: a client ID and secret, which a Servis.ai admin can give you. Put them in the module's settings, then tap **Connect Servis.ai** and sign in with your own Servis.ai account. Muster keeps the sign-in and adds it to the module's requests; the module never sees your token. Tickets are read with your access, as you.
