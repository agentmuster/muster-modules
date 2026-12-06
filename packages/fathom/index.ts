import {defineModule, type FeedItem, type ModuleContext} from '@agentmuster/module-sdk';

// Puts the owner's Fathom meetings in the Inbox once Fathom has written their summary and action items, through
// Fathom's API with the owner's API key. A meeting counts as the owner's when they were invited, recorded it, or
// were assigned one of its action items; team meetings they had no part in are left out.

const API = 'https://api.fathom.ai/external/v1';
const MAX_PAGES = 5;
/** Fathom writes summaries a few minutes after a call; each check looks back past GIVE_UP_MS for ones that were not ready. */
const OVERLAP_MS = 26 * 60 * 60_000;
/** A meeting still without a summary after this long is put in the Inbox with what Fathom has. */
const GIVE_UP_MS = 24 * 60 * 60_000;
const MAX_SUMMARY = 3000;

type State = {
  /** When the previous check started. */
  since?: string;
  /** Meetings already in the Inbox, newest last. */
  done?: number[];
};

async function fathom(ctx: ModuleContext, route: string) {
  const key = ctx.secret('apiKey');
  if (!key) throw new Error('Add your Fathom API key in Settings → Modules → Fathom.');
  const response = await ctx.fetch(API + route, {headers: {'X-Api-Key': key, accept: 'application/json'}});
  if (response.status === 401 || response.status === 403) throw new Error('Fathom refused the API key. Make a new one in Fathom → Settings → API Access.');
  if (response.status === 429) throw new Error('Fathom is rate limiting requests; the next check will try again.');
  if (!response.ok) throw new Error(`Fathom answered ${response.status}.`);
  return response.json() as Promise<any>;
}

const lower = (value: unknown) => String(value ?? '').trim().toLowerCase();
const mine = (email: string) => (person: any) => !!email && lower(person?.email) === email;

/** Whether the owner took part: invited, recorded it, or was given an action item. */
export function involves(meeting: any, email: string) {
  const me = mine(email);
  return me(meeting?.recorded_by) || (meeting?.calendar_invitees ?? []).some(me) || (meeting?.action_items ?? []).some((a: any) => me(a?.assignee));
}

/** Fathom has finished the meeting: its summary and action items are written. */
export function ready(meeting: any) {
  return Array.isArray(meeting?.action_items) && !!meeting?.default_summary?.markdown_formatted;
}

/** The Inbox text: the owner's action items first, then everyone else's, then the summary. */
export function meetingText(meeting: any, email: string) {
  const me = mine(email);
  const open = (meeting?.action_items ?? []).filter((a: any) => !a?.completed);
  const line = (a: any) => `• ${String(a?.description ?? '').trim()}${a?.recording_timestamp ? ` (at ${a.recording_timestamp})` : ''}`;
  const yours = open.filter((a: any) => me(a?.assignee));
  const others = open.filter((a: any) => !me(a?.assignee));
  const parts: string[] = [];
  if (yours.length) parts.push(`Action items for you:\n${yours.map(line).join('\n')}`);
  if (others.length) {
    parts.push(`Other action items:\n${others.map((a: any) => `${line(a)} — ${a?.assignee?.name ?? 'unassigned'}`).join('\n')}`);
  }
  const summary = String(meeting?.default_summary?.markdown_formatted ?? '').trim();
  if (summary) parts.push(summary.length > MAX_SUMMARY ? summary.slice(0, MAX_SUMMARY) + '…' : summary);
  else parts.push('Fathom has not written a summary for this meeting.');
  const people = (meeting?.calendar_invitees ?? []).map((p: any) => p?.name || p?.email).filter(Boolean);
  if (people.length) parts.push(`Invited: ${people.slice(0, 15).join(', ')}${people.length > 15 ? ` and ${people.length - 15} more` : ''}`);
  return parts.join('\n\n');
}

async function meetings(ctx: ModuleContext, after: string, extra = '') {
  const found: any[] = [];
  let cursor = '';
  for (let page = 0; page < MAX_PAGES; page++) {
    const query = `?created_after=${encodeURIComponent(after)}&include_summary=true&include_action_items=true${extra}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const data = await fathom(ctx, '/meetings' + query);
    found.push(...(data?.items ?? []));
    cursor = data?.next_cursor ?? '';
    if (!cursor) break;
  }
  return found;
}

function ownerEmail(ctx: ModuleContext) {
  const email = lower(ctx.settings.email);
  if (!email.includes('@')) throw new Error('Add the email you use in Fathom in Settings → Modules → Fathom.');
  return email;
}

// Agent tools: plain text for the model.

const clamp = (value: unknown, low: number, high: number, fallback: number) =>
  Number.isFinite(Number(value)) ? Math.min(high, Math.max(low, Math.round(Number(value)))) : fallback;

async function listMeetings(ctx: ModuleContext, input: Record<string, any>) {
  const email = ownerEmail(ctx);
  const days = clamp(input.days, 1, 90, 14);
  const words = lower(input.query).split(/\s+/).filter(Boolean);
  const after = new Date(Date.now() - days * 86_400_000).toISOString();
  const list = (await meetings(ctx, after))
    .filter(m => input.everyone === true || involves(m, email))
    .filter(m => !words.length || words.every(w => lower(`${m.title} ${(m.calendar_invitees ?? []).map((p: any) => `${p.name} ${p.email}`).join(' ')}`).includes(w)));
  if (!list.length) return `No Fathom meetings in the last ${days} days${words.length ? ` matching "${input.query}"` : ''}.`;
  return list
    .map(m => {
      const when = String(m.recording_start_time ?? m.created_at ?? '').slice(0, 16).replace('T', ' ');
      const items = (m.action_items ?? []).filter((a: any) => mine(email)(a?.assignee) && !a.completed).length;
      return `- ${when}Z ${m.title} | recorded by ${m.recorded_by?.name ?? 'someone'}${items ? ` | ${items} action items for you` : ''}\n  recording_id=${m.recording_id} ${m.url ?? ''}`;
    })
    .join('\n');
}

async function readMeeting(ctx: ModuleContext, input: Record<string, any>) {
  const id = String(input.recording_id ?? '').trim();
  if (!/^\d+$/.test(id)) throw new Error('recording_id is required (a number, from fathom_list_meetings or an Inbox item).');
  const summary = await fathom(ctx, `/recordings/${id}/summary`);
  const text = String(summary?.summary?.markdown_formatted ?? summary?.markdown_formatted ?? '').trim() || 'No summary.';
  if (input.transcript !== true) return text;
  const data = await fathom(ctx, `/recordings/${id}/transcript`);
  const lines = (data?.transcript ?? []).map((t: any) => `[${t.timestamp}] ${t.speaker?.display_name ?? 'Speaker'}: ${t.text}`);
  const transcript = lines.join('\n');
  return `${text}\n\nTranscript:\n${transcript.length > 60_000 ? transcript.slice(0, 60_000) + '\n[…transcript trimmed]' : transcript || '(none)'}`;
}

export default defineModule({
  tools: {
    fathom_list_meetings: listMeetings,
    fathom_read_meeting: readMeeting,
  },
  feeds: {
    meetings: {
      async list(ctx, previous) {
        const state: State = previous && typeof previous === 'object' ? {...previous} : {};
        const email = ownerEmail(ctx);
        const started = new Date().toISOString();
        const days = Number(ctx.settings.lookbackDays) > 0 ? Number(ctx.settings.lookbackDays) : 2;
        const after = state.since
          ? new Date(Date.parse(state.since) - OVERLAP_MS).toISOString()
          : new Date(Date.now() - days * 86_400_000).toISOString();
        const done = new Set(state.done ?? []);
        const items: FeedItem[] = [];
        for (const meeting of await meetings(ctx, after)) {
          const id = Number(meeting.recording_id);
          if (!id || done.has(id) || !involves(meeting, email)) continue;
          const ended = Date.parse(meeting.recording_end_time ?? meeting.created_at ?? '') || Date.now();
          if (!ready(meeting) && Date.now() - ended < GIVE_UP_MS) continue;
          done.add(id);
          items.push({
            id: String(id),
            title: String(meeting.title ?? meeting.meeting_title ?? 'Meeting'),
            place: meeting.calendar_invitees_domains_type === 'one_or_more_external' ? 'Fathom meeting with external guests' : 'Fathom meeting',
            author: meeting.recorded_by?.name ?? undefined,
            text: meetingText(meeting, email),
            time: new Date(ended).toISOString(),
            url: typeof meeting.url === 'string' ? meeting.url : undefined,
          });
        }
        return {items, state: {since: started, done: [...done].slice(-500)}};
      },
    },
  },
});
