import {defineModule, type FeedImage, type FeedItem, type ModuleContext} from '@agentmuster/module-sdk';

// Servis.ai support tickets for Muster: new tickets assigned to the owner and new notes on them go to the Inbox, one
// conversation per ticket, and agents can read a ticket with its notes. The owner connects the module to Servis.ai
// (FreeAgent) once in Muster; Muster adds the token to the module's requests, so the module never handles it.

// The ticket fields of the Servis.ai support workspace.
const FIELD = {title: 'ticket_field0', status: 'ticket_field41', priority: 'ticket_field5', assignee: 'ticket_field32', description: 'ticket_field66'};
const LIST_QUERY = `
query listEntityValues($entity: String!, $limit: Int, $offset: Int, $order: [[String]], $pattern: String, $filters: [Filter]) {
  listEntityValues(entity: $entity, limit: $limit, offset: $offset, order: $order, pattern: $pattern, filters: $filters) {
    count
    entity_values { id seq_id field_values }
  }
}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const BASE_URL = 'https://freeagent.network';

async function query(ctx: ModuleContext, text: string, variables: Record<string, unknown> = {}): Promise<any> {
  const response = await ctx.fetch(BASE_URL + '/api/graphql', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({query: text, variables}),
  });
  if (response.status === 401) throw new Error('Servis.ai refused the sign-in. Connect again in Settings → Modules → Servis.ai tickets.');
  if (!response.ok) throw new Error(`Servis.ai answered ${response.status}.`);
  const result = await response.json();
  if (result.errors?.length) throw new Error('Servis.ai: ' + String(result.errors[0]?.message ?? 'query failed').slice(0, 300));
  return result.data;
}

/** Whose tickets to watch: the assignee setting, or whoever connected the module (a signed-in app may not ask who it is). */
function assigneeOf(ctx: ModuleContext): string {
  const set = String(ctx.settings.assignee || '').trim();
  if (set) {
    if (!UUID.test(set)) throw new Error('The assignee setting must be a Servis.ai user ID (a UUID), or empty for you.');
    return set;
  }
  if (UUID.test(String(ctx.account || ''))) return ctx.account!;
  throw new Error('Connect Servis.ai again in Settings → Modules → Servis.ai tickets; it did not say who signed in.');
}

const field = (values: any, key: string): string => {
  const f = values?.[key];
  return f ? f.formatted_value || f.display_value || f.value || '' : '';
};
/** A field's machine value, such as an ISO time, when the API gives one. */
const raw = (values: any, key: string): any => {
  const f = values?.[key];
  return f ? f.value ?? f.formatted_value ?? '' : '';
};
const iso = (value: unknown) => {
  const time = Date.parse(String(value || ''));
  return Number.isFinite(time) ? new Date(time).toISOString() : new Date().toISOString();
};
const plain = (html: unknown) =>
  String(html || '')
    .replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<img[^>]*>/gi, ' [image] ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>|<\/div>|<\/li>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

// Screenshots are <img> tags in the description or note HTML: public S3 links or data: URIs. The note's files
// field stays empty for them.
const MAX_IMAGES = 6;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** The pictures in rich HTML, at most six. */
export function imageSources(html: unknown) {
  const sources: string[] = [];
  for (const match of String(html || '').matchAll(/<img\b[^>]*\bsrc=["']([^"']+)["']/gi)) {
    const src = match[1].replace(/&amp;/g, '&');
    if ((src.startsWith('https://') || src.startsWith('data:image/')) && !sources.includes(src)) sources.push(src);
    if (sources.length >= MAX_IMAGES) break;
  }
  return sources;
}

/** Downloads pictures with the module's fetch, so only hosts in the manifest are reached. Failures are left out. */
async function fetchImages(ctx: ModuleContext, sources: string[]) {
  const images: FeedImage[] = [];
  for (const src of sources) {
    try {
      if (src.startsWith('data:')) {
        const match = /^data:([^;,]+);base64,(.*)$/s.exec(src);
        if (match) images.push({data: match[2], mimeType: match[1]});
        continue;
      }
      const response = await ctx.fetch(src);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > MAX_IMAGE_BYTES) throw new Error('larger than 10 MB');
      images.push({data: bytes.toString('base64')});
    } catch (error: any) {
      ctx.log(`Ticket picture not fetched from ${src.slice(0, 60)}: ${error?.message ?? error}`);
    }
  }
  return images;
}

function ticketOf(ev: any) {
  const fv = ev.field_values || {};
  return {
    uuid: ev.id,
    number: ev.seq_id || field(fv, 'seq_id'),
    title: field(fv, FIELD.title) || '(no title)',
    status: field(fv, FIELD.status),
    priority: field(fv, FIELD.priority),
    assignee: field(fv, FIELD.assignee),
    description: plain(raw(fv, FIELD.description) || field(fv, FIELD.description)),
    images: imageSources(raw(fv, FIELD.description) || field(fv, FIELD.description)),
    createdBy: field(fv, 'created_by'),
    createdAt: iso(raw(fv, 'created_at')),
  };
}

function noteOf(ev: any) {
  const fv = ev.field_values || {};
  const html = raw(fv, 'note_fa_field0') || field(fv, 'note_fa_field0');
  return {uuid: ev.id, number: ev.seq_id, text: plain(html), images: imageSources(html), by: field(fv, 'created_by'), at: iso(raw(fv, 'created_at')), ticket: ([] as unknown[]).concat(raw(fv, 'reference_values') || []).map(String)};
}

async function notesFor(ctx: ModuleContext, uuids: string[], limit = 50) {
  if (!uuids.length) return [];
  const data = await query(ctx, LIST_QUERY, {entity: 'note_fa', order: [['created_at', 'desc']], limit, offset: 0, filters: [{field_name: 'reference_values', operator: 'includes', values: uuids}]});
  return (data.listEntityValues?.entity_values ?? []).map(noteOf);
}

async function readTicket(ctx: ModuleContext, input: Record<string, any>) {
  const baseUrl = BASE_URL;
  const id = String(input.ticket || '').trim();
  if (!id) throw new Error('Give a ticket number or UUID.');
  const filters = UUID.test(id) ? [{field_name: 'id', operator: 'includes', values: [id]}] : undefined;
  const data = await query(ctx, LIST_QUERY, {entity: 'ticket', limit: 1, offset: 0, ...(filters ? {filters} : {pattern: id.startsWith('TIC') ? id : 'TIC' + id.replace(/\D/g, '')})});
  const ev = data.listEntityValues?.entity_values?.[0];
  if (!ev) throw new Error(`Ticket ${id} not found.`);
  const t = ticketOf(ev);
  const notes = (await notesFor(ctx, [t.uuid])).reverse();
  return [
    `${t.number} · ${t.title}`,
    `Status: ${t.status || '-'} · Priority: ${t.priority || '-'} · Assignee: ${t.assignee || '-'}`,
    `Created ${t.createdAt.slice(0, 16).replace('T', ' ')} by ${t.createdBy || '-'}`,
    `${baseUrl}/ticket/view/${t.uuid}`,
    '',
    t.description || '(no description)',
    ...pictureLines(t.images),
    '',
    `Notes (${notes.length}, oldest first):`,
    ...notes.map((n: any) => [`\n--- ${n.at.slice(0, 16).replace('T', ' ')} · ${n.by || 'unknown'}\n${n.text}`, ...pictureLines(n.images)].join('\n')),
    ...(t.images.length || notes.some((n: any) => n.images.length)
      ? ['', 'Open each image before acting: screenshots often hold the actual problem.']
      : []),
  ].join('\n');
}

/** Where the pictures of a description or note are, for the agent tool. */
const pictureLines = (images: string[]) =>
  images.length ? [`[${images.length} image${images.length === 1 ? '' : 's'}: ${images.map(src => (src.startsWith('data:') ? 'inline image' : src)).join(' ')}]`] : [];

export default defineModule({
  tools: {
    servis_read_ticket: readTicket,
  },
  feeds: {
    mine: {
      /** New tickets assigned to the owner, and new notes on them; each ticket is its own conversation. */
      async list(ctx, previous) {
        const baseUrl = BASE_URL;
        const state: any = previous && typeof previous === 'object' ? {...previous} : {};
        const assignee = assigneeOf(ctx);
        const days = Number(ctx.settings.lookbackDays) > 0 ? Number(ctx.settings.lookbackDays) : 2;
        const floor = state.since || new Date(Date.now() - days * 86_400_000).toISOString();
        const started = new Date().toISOString();
        const seen = new Set<string>(state.tickets || []);
        const skip = String(ctx.settings.skipAuthors || '').split(',').map((name: string) => name.trim().toLowerCase()).filter(Boolean);

        // Latest activity first, so an older ticket newly assigned to the owner is not missed.
        const data = await query(ctx, LIST_QUERY, {entity: 'ticket', limit: 40, offset: 0, order: [['updated_at', 'desc']], filters: [{field_name: FIELD.assignee, values: [assignee], operator: 'includes'}]});
        const tickets = (data.listEntityValues?.entity_values ?? []).map(ticketOf);
        const byUuid = new Map(tickets.map((t: any) => [t.uuid, t]));
        const items: FeedItem[] = [];
        const pending: {at: number; sources: string[]}[] = [];
        for (const t of tickets) {
          // A ticket not seen before is new to the owner: just assigned, or created within the first look-back.
          if (seen.has(t.uuid)) continue;
          if (!state.since && t.createdAt < floor) continue;
          if (t.images.length) pending.push({at: items.length, sources: t.images});
          items.push({
            id: 'ticket:' + t.uuid,
            group: t.uuid,
            title: `${t.number} · ${t.title}`,
            place: 'Assigned to you',
            author: t.createdBy || undefined,
            text: [`${t.title}`, `Status: ${t.status || '-'} · Priority: ${t.priority || '-'}`, '', t.description].filter(line => line !== undefined).join('\n').slice(0, 4000),
            time: t.createdAt,
            url: `${baseUrl}/ticket/view/${t.uuid}`,
          });
        }
        for (const note of await notesFor(ctx, tickets.map((t: any) => t.uuid))) {
          if (note.at <= floor) continue;
          if (note.by && skip.includes(note.by.toLowerCase())) continue;
          const t: any = note.ticket.map((uuid: string) => byUuid.get(uuid)).find(Boolean);
          if (!t) continue;
          if (note.images.length) pending.push({at: items.length, sources: note.images});
          items.push({
            id: 'note:' + note.uuid,
            group: t.uuid,
            title: `${t.number} · ${t.title}`,
            place: 'New note on your ticket',
            author: note.by || undefined,
            text: note.text.slice(0, 4000),
            time: note.at,
            url: `${baseUrl}/ticket/view/${t.uuid}`,
          });
        }
        for (const {at, sources} of pending) {
          const images = await fetchImages(ctx, sources);
          if (images.length) items[at].images = images;
        }
        return {items, state: {since: started, tickets: [...new Set<string>(tickets.map((t: any) => t.uuid).concat([...seen]))].slice(0, 500)}};
      },
    },
  },
});
