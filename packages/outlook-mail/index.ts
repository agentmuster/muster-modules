import {defineModule, type FeedImage, type FeedItem, type ModuleContext} from '@agentmuster/module-sdk';

// Puts Outlook mail meant for the owner in the Inbox, through Microsoft Graph called via the Composio CLI.
// Each check reads the inbox from the last message it saw. Newsletters, mailing lists and automatic replies are left
// out before triage, so the model only reads mail a person sent.

const GRAPH = 'https://graph.microsoft.com/v1.0';
const LIST_FIELDS = [
  'id', 'conversationId', 'subject', 'from', 'toRecipients', 'ccRecipients', 'receivedDateTime', 'isRead', 'isDraft',
  'hasAttachments', 'uniqueBody', 'bodyPreview', 'webLink', 'internetMessageHeaders',
].join(',');
const MAX_PAGES = 5;
const MAX_IMAGES = 6;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** Inline pictures smaller than this are almost always signature logos and icons. */
const MIN_INLINE_BYTES = 10 * 1024;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** The owner: every address of theirs, so mail to an alias still counts as mail to them. */
type Me = {emails: string[]; name: string};
type State = {
  me?: Me;
  /** Received time of the newest message already handled. */
  since?: string;
  /** Ids received at exactly that time, so the next check, which starts there, skips them. */
  seenAt?: string[];
};

async function graph(ctx: ModuleContext, route: string) {
  if (!ctx.composio) throw new Error('This module needs the composio connector.');
  const data = await ctx.composio(route.startsWith('http') ? route : GRAPH + route, {toolkit: 'outlook'});
  if (data?.error) throw new Error(`Microsoft Graph: ${data.error.message ?? data.error.code ?? 'request failed'}`);
  return data;
}

/** Email HTML to plain text: no styles or scripts, line breaks kept, entities decoded. */
export function htmlToText(html: string) {
  return String(html ?? '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(head|style|script|title)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<img[^>]*\balt="([^"]+)"[^>]*>/gi, '[image: $1]')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '• ')
    .replace(/<\/(p|div|li|h[1-6]|blockquote|tr|table)>/gi, '\n')
    .replace(/<\/t[dh]>/gi, '\t')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&amp;/g, '&')
    .replace(/\u200b|\u00ad/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const header = (message: any, name: string) =>
  (message?.internetMessageHeaders ?? []).find((h: any) => String(h?.name).toLowerCase() === name)?.value as string | undefined;
const addressOf = (person: any) => String(person?.emailAddress?.address ?? '').toLowerCase();
const nameOf = (person: any) => person?.emailAddress?.name || person?.emailAddress?.address || 'Someone';

/** Mail sent in bulk: newsletters, mailing lists, marketing. Their senders add these headers. */
export function isBulk(message: any) {
  return !!header(message, 'list-unsubscribe') || !!header(message, 'list-id') || /^(bulk|list|junk)$/i.test(header(message, 'precedence') ?? '');
}

/** Out-of-office and other replies a mail server sent by itself. */
export function isAutomatic(message: any) {
  const submitted = header(message, 'auto-submitted');
  return (!!submitted && submitted.toLowerCase() !== 'no') || /^(automatic reply|auto-reply|out of office)\b/i.test(message?.subject ?? '');
}

/** The addresses and domains in the "Skip mail from" setting. */
export function skipList(setting: unknown) {
  return String(setting ?? '')
    .split(/[\s,;]+/)
    .map(entry => entry.trim().toLowerCase().replace(/^@/, ''))
    .filter(Boolean);
}

export function skipped(address: string, list: string[]) {
  const domain = address.split('@')[1] ?? '';
  return list.some(entry => (entry.includes('@') ? address === entry : domain === entry || domain.endsWith('.' + entry)));
}

/** Why a message stays out of the Inbox, or undefined when it should go in. */
export function skipReason(message: any, me: Me, settings: Record<string, any>) {
  const from = addressOf(message?.from);
  if (message?.isDraft) return 'draft';
  if (from && me.emails.includes(from)) return 'sent by the owner';
  if (settings.bulk !== 'include' && isBulk(message)) return 'bulk';
  if (isAutomatic(message)) return 'automatic reply';
  if (from && skipped(from, skipList(settings.skipSenders))) return 'skipped sender';
  return undefined;
}

/** "To you", "CC" or "To a group", so triage can tell how directly the mail was meant for the owner. */
function placeOf(message: any, me: Me) {
  if ((message?.toRecipients ?? []).some((r: any) => me.emails.includes(addressOf(r)))) return 'Email to you';
  if ((message?.ccRecipients ?? []).some((r: any) => me.emails.includes(addressOf(r)))) return 'Email, you in CC';
  return 'Email to a group or list';
}

function bodyOf(message: any) {
  const body = message?.uniqueBody;
  const text = body?.contentType === 'text' ? String(body.content ?? '').trim() : htmlToText(body?.content ?? '');
  return text || String(message?.bodyPreview ?? '').trim();
}

/** The new part of each earlier message in the conversation, as "Name: text" lines, including the owner's replies. */
async function contextOf(ctx: ModuleContext, conversationId: string, before: string) {
  const filter = encodeURIComponent(`conversationId eq '${conversationId.replace(/'/g, "''")}'`);
  const data = await graph(ctx, `/me/messages?$filter=${filter}&$select=from,receivedDateTime,uniqueBody,bodyPreview,isDraft&$top=25`);
  const earlier = (data?.value ?? [])
    .filter((m: any) => !m.isDraft && Date.parse(m.receivedDateTime) < Date.parse(before))
    .sort((a: any, b: any) => Date.parse(a.receivedDateTime) - Date.parse(b.receivedDateTime))
    .slice(-4);
  return earlier.map((m: any) => `${nameOf(m.from)}: ${bodyOf(m).slice(0, 600)}`).join('\n') || undefined;
}

/** Pictures in the message: attached screenshots, and inline ones big enough not to be a signature logo. */
async function attachmentsOf(ctx: ModuleContext, message: any) {
  const inline = /src="cid:/i.test(message?.uniqueBody?.content ?? '');
  if (!message?.hasAttachments && !inline) return {images: [] as FeedImage[], names: [] as string[]};
  const id = encodeURIComponent(message.id);
  const list: any[] = (await graph(ctx, `/me/messages/${id}/attachments?$select=id,name,contentType,size,isInline`))?.value ?? [];
  const names = list.filter(a => !a.isInline).map(a => String(a.name ?? 'file'));
  const images: FeedImage[] = [];
  for (const attachment of list) {
    if (images.length >= MAX_IMAGES) break;
    const type = String(attachment.contentType ?? '').toLowerCase();
    if (!IMAGE_TYPES.includes(type) || attachment.size > MAX_IMAGE_BYTES) continue;
    if (attachment.isInline && attachment.size < MIN_INLINE_BYTES) continue;
    try {
      const file = await graph(ctx, `/me/messages/${id}/attachments/${encodeURIComponent(attachment.id)}`);
      if (typeof file?.contentBytes === 'string' && file.contentBytes) images.push({data: file.contentBytes, mimeType: type});
    } catch (error: any) {
      ctx.log(`Email picture not fetched: ${error?.message ?? error}`);
    }
  }
  return {images, names};
}

async function inboxItems(ctx: ModuleContext, state: State, me: Me, floor: string) {
  const focused = ctx.settings.inbox !== 'all';
  const filter = `receivedDateTime ge ${floor}${focused ? " and inferenceClassification eq 'focused'" : ''}`;
  let next: string | undefined =
    `/me/mailFolders/inbox/messages?$filter=${encodeURIComponent(filter)}&$orderby=receivedDateTime asc&$top=50&$select=${LIST_FIELDS}`;
  const messages: any[] = [];
  for (let page = 0; next && page < MAX_PAGES; page++) {
    const data = await graph(ctx, next);
    messages.push(...(data?.value ?? []));
    next = data?.['@odata.nextLink'];
  }
  const seenAt = new Set(state.seenAt ?? []);
  const items: FeedItem[] = [];
  const contexts = new Map<string, Promise<string | undefined>>();
  let newest = state.since;
  for (const message of messages) {
    if (message.receivedDateTime === state.since && seenAt.has(message.id)) continue;
    newest = message.receivedDateTime;
    const reason = skipReason(message, me, ctx.settings);
    if (reason) continue;
    const {images, names} = await attachmentsOf(ctx, message);
    const body = bodyOf(message);
    const reply = /^(re|fw|fwd):/i.test(message.subject ?? '');
    let context: string | undefined;
    if (reply && message.conversationId) {
      const key = `${message.conversationId}|${message.receivedDateTime}`;
      if (!contexts.has(key)) contexts.set(key, contextOf(ctx, message.conversationId, message.receivedDateTime).catch(() => undefined));
      context = await contexts.get(key);
    }
    const item: FeedItem = {
      id: message.id,
      group: message.conversationId,
      title: String(message.subject ?? '').trim() || '(no subject)',
      place: placeOf(message, me),
      author: nameOf(message.from),
      text: [body || '[no text]', names.length ? `[attachments: ${names.join(', ')}]` : ''].filter(Boolean).join('\n\n'),
      time: message.receivedDateTime,
      url: typeof message.webLink === 'string' ? message.webLink : undefined,
      context,
      read: message.isRead === true,
    };
    if (images.length) item.images = images;
    items.push(item);
  }
  const lastIds = messages.filter(m => m.receivedDateTime === newest).map(m => m.id);
  const sameTime = newest === state.since ? [...seenAt, ...lastIds] : lastIds;
  // More pages than one check reads: the next check carries on from the last message read.
  return {items, since: newest, seenAt: [...new Set(sameTime)].slice(-200)};
}

// Agent tools: plain text for the model, with the ids needed to read further.

const stamp = (iso: string) => (iso ? iso.slice(0, 16).replace('T', ' ') + 'Z' : '');
const clamp = (value: unknown, low: number, high: number, fallback: number) =>
  Number.isFinite(Number(value)) ? Math.min(high, Math.max(low, Math.round(Number(value)))) : fallback;

async function searchMail(ctx: ModuleContext, input: Record<string, any>) {
  const query = String(input.query ?? '').trim();
  if (!query) throw new Error('query is required.');
  const top = clamp(input.limit, 1, 25, 10);
  const search = encodeURIComponent(`"${query.replace(/"/g, '')}"`);
  const data = await graph(ctx, `/me/messages?$search=${search}&$top=${top}&$select=id,conversationId,subject,from,receivedDateTime,bodyPreview,webLink`);
  const hits: any[] = data?.value ?? [];
  if (!hits.length) return `No mail matches "${query}".`;
  return hits
    .map((m, index) =>
      [
        `${index + 1}. ${stamp(m.receivedDateTime)} ${nameOf(m.from)} | ${m.subject ?? '(no subject)'}`,
        `   ${String(m.bodyPreview ?? '').replace(/\s+/g, ' ').slice(0, 300)}`,
        `   conversation_id=${m.conversationId}`,
        m.webLink ? `   link: ${m.webLink}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    )
    .join('\n\n');
}

async function readConversation(ctx: ModuleContext, input: Record<string, any>) {
  const id = String(input.conversation_id ?? '').trim();
  if (!id) throw new Error('conversation_id is required (from outlook_search or an Inbox item).');
  const filter = encodeURIComponent(`conversationId eq '${id.replace(/'/g, "''")}'`);
  const data = await graph(ctx, `/me/messages?$filter=${filter}&$select=from,toRecipients,ccRecipients,receivedDateTime,subject,uniqueBody,bodyPreview,isDraft,hasAttachments&$top=50`);
  const messages = (data?.value ?? [])
    .filter((m: any) => !m.isDraft)
    .sort((a: any, b: any) => Date.parse(a.receivedDateTime) - Date.parse(b.receivedDateTime));
  if (!messages.length) return 'No messages in that conversation.';
  const people = (list: any[]) => (list ?? []).map(nameOf).join(', ');
  const blocks = messages.map((m: any) =>
    [
      `${stamp(m.receivedDateTime)} ${nameOf(m.from)} → ${people(m.toRecipients) || 'nobody'}${m.ccRecipients?.length ? ` (cc ${people(m.ccRecipients)})` : ''}`,
      bodyOf(m).slice(0, 4000) || '[no text]',
      m.hasAttachments ? '[has attachments]' : '',
    ]
      .filter(Boolean)
      .join('\n'),
  );
  return `Subject: ${messages[0].subject ?? '(no subject)'}\n${messages.length} messages, oldest first:\n\n${blocks.join('\n\n---\n\n')}`;
}

export default defineModule({
  tools: {
    outlook_search: searchMail,
    outlook_read_conversation: readConversation,
  },
  feeds: {
    inbox: {
      async list(ctx, previous) {
        const state: State = previous && typeof previous === 'object' ? {...previous} : {};
        if (!state.me?.emails) {
          const me = await graph(ctx, '/me?$select=mail,userPrincipalName,proxyAddresses,displayName');
          const aliases = (me.proxyAddresses ?? []).filter((a: string) => /^smtp:/i.test(a)).map((a: string) => a.slice(5));
          state.me = {emails: [...new Set([me.mail, me.userPrincipalName, ...aliases].filter(Boolean).map((a: string) => a.toLowerCase()))], name: me.displayName ?? ''};
        }
        const others = skipList(ctx.settings.otherAddresses).filter(a => a.includes('@'));
        const me = {...state.me, emails: [...new Set([...state.me.emails, ...others])]};
        const days = Number(ctx.settings.lookbackDays) > 0 ? Number(ctx.settings.lookbackDays) : 2;
        const floor = state.since ?? new Date(Date.now() - days * 86_400_000).toISOString();
        const found = await inboxItems(ctx, state, me, floor);
        return {items: found.items, state: {...state, since: found.since ?? floor, seenAt: found.seenAt}};
      },
    },
  },
});
