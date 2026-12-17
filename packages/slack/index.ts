import {defineModule, type FeedImage, type FeedItem, type ModuleContext} from '@agentmuster/module-sdk';

// Finds Slack messages meant for the owner through Slack's Web API, called via the Composio CLI with the owner's own
// Slack sign-in. A few searches find what is new (direct messages, @mentions, thread replies); only the conversations
// and threads they point to are then read, so a busy workspace costs about as much as a quiet one.

const API = 'https://slack.com/api/';
const DAY = 86_400_000;
/** Search can lag a little behind a new message, so every check looks back this far and skips what it has seen. */
const OVERLAP_MS = 60 * 60_000;
const SEARCH_PAGES = 5;
/** Conversations and threads read per check. The rest wait for the next check. */
const MAX_UNITS = 60;
const MAX_LOOKUPS = 50;
const USER_TTL_MS = 7 * DAY;
const GROUP_DM_TTL_MS = 6 * 60 * 60_000;
const MAX_IMAGES = 6;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

type Kind = 'im' | 'mpim' | 'private' | 'public';
type Me = {id: string; handle: string; team: string; url: string};
type State = {
  me?: Me;
  /** Start of the previous check. */
  since?: string;
  /** Messages already handled, as channel-ts → time, so a message found again is not reported twice. */
  seen?: Record<string, number>;
  users?: Record<string, {name: string; at: number}>;
  groupDms?: {at: number; list: {id: string; name: string}[]};
};
type Hit = {channel: string; kind: Kind; name: string; ts: string; thread?: string; user?: string; username?: string; text: string; permalink?: string};
type Unit = {key: string; channel: string; kind: Kind; name: string; thread?: string; hits: Map<string, Hit | undefined>; scan?: boolean};

async function slack(ctx: ModuleContext, method: string, params: Record<string, string | number | boolean | undefined> = {}) {
  if (!ctx.composio) throw new Error('This module needs the composio connector.');
  const url = new URL(API + method);
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
  const answer = await ctx.composio(url.toString(), {toolkit: 'slack'});
  const data = answer && typeof answer === 'object' && 'ok' in answer ? answer : answer?.data;
  if (!data || typeof data !== 'object') throw new Error(`Slack ${method} gave no answer.`);
  if (data.ok === false) throw new Error(slackError(method, data));
  return data;
}

function slackError(method: string, data: any) {
  const code = String(data.error ?? 'unknown_error');
  if (code === 'ratelimited') return `Slack is limiting requests (${method}). Muster tries again at the next check.`;
  if (['invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive'].includes(code)) {
    return 'The Slack connection is no longer valid. Run: composio link slack';
  }
  if (code === 'missing_scope') return `The Slack connection lacks the ${data.needed ?? 'needed'} permission. Run composio link slack again and approve it.`;
  return `Slack ${method}: ${code}`;
}

const ms = (ts: string) => Number(ts) * 1000;
const iso = (ts: string) => new Date(ms(ts)).toISOString();
const itemId = (channel: string, ts: string) => `${channel}-${ts}`;
const kindOf = (channel: any): Kind => (channel?.is_im ? 'im' : channel?.is_mpim ? 'mpim' : channel?.is_private || channel?.is_group ? 'private' : 'public');
const direct = (kind: Kind) => kind === 'im' || kind === 'mpim';
const dateBefore = (time: number) => new Date(time - DAY).toISOString().slice(0, 10);

/** Message events that are not something someone said, such as joins, topic changes and edits. */
const NOT_MESSAGES = new Set([
  'channel_join', 'channel_leave', 'channel_topic', 'channel_purpose', 'channel_name', 'channel_archive', 'channel_unarchive',
  'group_join', 'group_leave', 'group_topic', 'group_purpose', 'group_name', 'message_changed', 'message_deleted',
  'message_replied', 'pinned_item', 'unpinned_item', 'reminder_add', 'bot_add', 'bot_remove', 'tombstone', 'joiner_notification',
]);
const realMessage = (message: any) => !!message && typeof message.ts === 'string' && !NOT_MESSAGES.has(message.subtype);
const mentions = (text: unknown, id: string) => new RegExp(`<@${id}(\\|[^>]*)?>`).test(String(text ?? ''));

/** The thread a search match belongs to, from its permalink; undefined for a message that is not a reply. */
export function threadOf(permalink: string | undefined, ts: string) {
  if (!permalink) return undefined;
  try {
    const thread = new URL(permalink).searchParams.get('thread_ts');
    return thread && thread !== ts ? thread : undefined;
  } catch {
    return undefined;
  }
}

/** Channel, message and thread from a Slack message link. */
export function parseLink(link: string) {
  try {
    const url = new URL(link);
    const match = /\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})/.exec(url.pathname);
    if (!match) return undefined;
    const ts = `${match[2]}.${match[3]}`;
    return {channel: match[1], ts, thread: url.searchParams.get('thread_ts') ?? ts};
  } catch {
    return undefined;
  }
}

/** Slack's message markup to plain text: @names, #channels, links with their labels, entities decoded. */
export function mrkdwnToText(text: string, name: (id: string) => string | undefined = () => undefined) {
  return String(text ?? '')
    .replace(/<@([UW][A-Z0-9]+)(?:\|([^>]+))?>/g, (_, id: string, label?: string) => '@' + (name(id) ?? label ?? 'someone'))
    .replace(/<#([CG][A-Z0-9]+)(?:\|([^>]*))?>/g, (_, _id: string, label?: string) => '#' + (label || 'channel'))
    .replace(/<!subteam\^[A-Z0-9]+(?:\|([^>]+))?>/g, (_, label?: string) => label ?? '@group')
    .replace(/<!date\^[^|>]*\|([^>]*)>/g, '$1')
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, '@$1')
    .replace(/<(mailto:)?([^|>\s]+)\|([^>]+)>/g, (_, mailto: string | undefined, url: string, label: string) =>
      mailto || label === url ? label : `${label} (${url})`,
    )
    .replace(/<(?:mailto:)?([^>\s]+)>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The visible text of Block Kit blocks, for app messages that send no plain text. */
export function blocksText(blocks: unknown) {
  const out: string[] = [];
  const walk = (node: any) => {
    if (!node || typeof node !== 'object' || out.length > 60) return;
    if (Array.isArray(node)) return node.forEach(walk);
    if ((node.type === 'mrkdwn' || node.type === 'plain_text') && typeof node.text === 'string') return void out.push(node.text);
    if (node.type === 'text' && typeof node.text === 'string') return void out.push(node.text);
    for (const value of Object.values(node)) if (value && typeof value === 'object') walk(value);
  };
  walk(blocks);
  return out.join('\n');
}

function textOf(message: any, name: (id: string) => string | undefined) {
  let text = mrkdwnToText(message?.text ?? '', name);
  if (!text) {
    // Apps often post an attachment or blocks instead of text; link previews are left out when there is text.
    const attached = (message?.attachments ?? []).flatMap((a: any) => [a?.pretext, a?.title, a?.text ?? a?.fallback]).filter(Boolean);
    text = mrkdwnToText(attached.length ? attached.join('\n') : blocksText(message?.blocks), name);
  }
  const files = (message?.files ?? []).map((file: any) => file?.name ?? file?.title).filter(Boolean);
  if (files.length) text = [text, `[file: ${files.join(', ')}]`].filter(Boolean).join('\n');
  return text || '[no text]';
}

const authorOf = (message: any, name: (id: string) => string | undefined) =>
  (message?.user && name(message.user)) || message?.bot_profile?.name || message?.user_profile?.display_name || message?.username || 'Someone';

/** Names behind user ids, from the saved list or users.info. Unknown ones stay unknown rather than failing the check. */
async function lookUpUsers(ctx: ModuleContext, users: Record<string, {name: string; at: number}>, ids: Iterable<string>) {
  let lookups = 0;
  for (const id of new Set(ids)) {
    const known = users[id];
    if ((known && Date.now() - known.at < USER_TTL_MS) || lookups >= MAX_LOOKUPS) continue;
    lookups++;
    try {
      const user = (await slack(ctx, 'users.info', {user: id})).user ?? {};
      const profile = user.profile ?? {};
      const name = profile.display_name || profile.real_name || user.real_name || user.name;
      if (name) users[id] = {name, at: Date.now()};
    } catch (error: any) {
      ctx.log(`Slack user not looked up: ${error?.message ?? error}`);
    }
  }
}

/** User ids a message names: its author and the people it @mentions. */
function idsIn(message: any) {
  const ids: string[] = message?.user ? [message.user] : [];
  for (const match of String(message?.text ?? '').matchAll(/<@([UW][A-Z0-9]+)/g)) ids.push(match[1]);
  return ids;
}

/** Messages a search finds since the floor, newest first. */
async function search(ctx: ModuleContext, query: string, floor: number) {
  const hits: Hit[] = [];
  for (let page = 1; page <= SEARCH_PAGES; page++) {
    const data = await slack(ctx, 'search.messages', {query, count: 100, sort: 'timestamp', sort_dir: 'desc', page});
    const matches: any[] = data.messages?.matches ?? [];
    for (const match of matches) {
      if (!match?.channel?.id || typeof match.ts !== 'string') continue;
      if (ms(match.ts) <= floor) return hits;
      hits.push({
        channel: match.channel.id,
        kind: kindOf(match.channel),
        name: String(match.channel.name ?? ''),
        ts: match.ts,
        thread: threadOf(match.permalink, match.ts),
        user: match.user,
        username: match.username,
        text: String(match.text ?? ''),
        permalink: match.permalink,
      });
    }
    if (matches.length < 100 || page >= Number(data.messages?.paging?.pages ?? page)) break;
  }
  return hits;
}

type Conversation = {id: string; name: string; user?: string; im: boolean; gone: boolean};

/** Conversations of these types the owner is in, up to 1,000. gone: a DM with someone no longer in the workspace. */
async function myConversations(ctx: ModuleContext, types: string) {
  const list: Conversation[] = [];
  let cursor = '';
  for (let page = 0; page < 5; page++) {
    const data = await slack(ctx, 'users.conversations', {types, exclude_archived: true, limit: 200, cursor});
    for (const channel of data.channels ?? []) {
      list.push({id: channel.id, name: String(channel.name ?? ''), user: channel.user, im: !!channel.is_im, gone: !!channel.is_user_deleted});
    }
    cursor = data.response_metadata?.next_cursor ?? '';
    if (!cursor) break;
  }
  return list;
}

/** The group DMs the owner is in, kept for a few hours. */
async function groupDms(ctx: ModuleContext, state: State) {
  if (state.groupDms && Date.now() - state.groupDms.at < GROUP_DM_TTL_MS) return state.groupDms.list;
  state.groupDms = {at: Date.now(), list: await myConversations(ctx, 'mpim')};
  return state.groupDms.list;
}

/** A group DM's people from its name (mpdm-alex--dana--sam-1), without the owner. */
export function groupName(name: string, handle: string) {
  const people = name.replace(/^mpdm-/, '').replace(/-\d+$/, '').split('--').filter(person => person && person !== handle);
  return people.length ? `Group DM with ${people.join(', ')}` : 'Group DM';
}

/** The messages around a unit's new ones, oldest first: a thread whole, or a conversation's latest. */
async function readUnit(ctx: ModuleContext, unit: Unit) {
  if (unit.thread) return (await slack(ctx, 'conversations.replies', {channel: unit.channel, ts: unit.thread, limit: 200})).messages ?? [];
  if (direct(unit.kind)) return ((await slack(ctx, 'conversations.history', {channel: unit.channel, limit: 50})).messages ?? []).slice().reverse();
  // A channel message that is not in a thread: the message and the few before it.
  const latest = [...unit.hits.keys()].sort((a, b) => ms(b) - ms(a))[0];
  const data = await slack(ctx, 'conversations.history', {channel: unit.channel, latest, inclusive: true, limit: 5});
  return (data.messages ?? []).slice().reverse();
}

const imageUrl = (file: any) => {
  if (!IMAGE_TYPES.has(String(file?.mimetype ?? ''))) return undefined;
  if (Number(file.size ?? 0) <= MAX_IMAGE_BYTES) return file.url_private_download ?? file.url_private;
  return file.thumb_1024 ?? file.thumb_720 ?? file.thumb_480;
};

/** Pictures in a message, downloaded through Composio. One that fails is left out rather than failing the check. */
async function imagesOf(ctx: ModuleContext, message: any): Promise<FeedImage[]> {
  const images: FeedImage[] = [];
  for (const url of (message?.files ?? []).map(imageUrl).filter(Boolean).slice(0, MAX_IMAGES)) {
    try {
      const file = await ctx.composio!(url, {toolkit: 'slack', binary: true});
      if (typeof file?.data === 'string' && file.data) images.push({data: file.data, mimeType: file.contentType});
    } catch (error: any) {
      ctx.log(`Slack picture not fetched: ${error?.message ?? error}`);
    }
  }
  return images;
}

const permalink = (me: Me, channel: string, ts: string, thread?: string) =>
  `${me.url.replace(/\/?$/, '/')}archives/${channel}/p${ts.replace('.', '')}${thread && thread !== ts ? `?thread_ts=${thread}&cid=${channel}` : ''}`;

async function inbox(ctx: ModuleContext, previous: unknown) {
  const state: State = previous && typeof previous === 'object' ? {...(previous as State)} : {};
  const started = Date.now();
  // 0 starts from now: only messages that arrive after Slack is switched on.
  const setting = Number(ctx.settings.lookbackDays ?? 2);
  const days = Number.isFinite(setting) && setting >= 0 ? Math.min(setting, 30) : 2;
  const floor = state.since ? Date.parse(state.since) - OVERLAP_MS : started - days * DAY;
  if (!state.me) {
    const auth = await slack(ctx, 'auth.test');
    state.me = {id: auth.user_id, handle: String(auth.user ?? ''), team: String(auth.team ?? 'Slack'), url: String(auth.url ?? 'https://slack.com/')};
  }
  const me = state.me;
  const seen: Record<string, number> = {};
  for (const [key, time] of Object.entries(state.seen ?? {})) if (time > started - (days + 2) * DAY) seen[key] = time;
  const users = {...(state.users ?? {})};
  const groupChats = ctx.settings.groupChats === 'all' ? 'all' : 'mentions';
  const channels = ['mentions', 'off'].includes(ctx.settings.channels) ? ctx.settings.channels : 'mentions-replies';

  // What is new: direct and group DMs, @mentions anywhere, and thread replies (kept below only in the owner's threads).
  const after = dateBefore(floor);
  const hits: Hit[] = [...(await search(ctx, `is:dm after:${after}`, floor))];
  if (channels !== 'off' || groupChats === 'mentions') hits.push(...(await search(ctx, `<@${me.id}> after:${after}`, floor)));
  if (channels === 'mentions-replies') hits.push(...(await search(ctx, `is:thread with:<@${me.id}> after:${after}`, floor)));

  const units = new Map<string, Unit>();
  const add = (hit: Hit) => {
    if (hit.user === me.id || seen[itemId(hit.channel, hit.ts)]) return;
    if (hit.kind === 'mpim' && groupChats !== 'all' && !mentions(hit.text, me.id)) return;
    if (!direct(hit.kind) && (channels === 'off' || (!hit.thread && !mentions(hit.text, me.id)))) return;
    const key = hit.thread ? `${hit.channel}:${hit.thread}` : direct(hit.kind) ? hit.channel : `${hit.channel}:${hit.ts}`;
    const unit: Unit = units.get(key) ?? {key, channel: hit.channel, kind: hit.kind, name: hit.name, thread: hit.thread, hits: new Map()};
    unit.hits.set(hit.ts, hit);
    units.set(key, unit);
  };
  hits.forEach(add);

  // "Every message" in group DMs: check each group DM's latest message, in case search does not count them as DMs.
  const info = new Map<string, any>();
  const infoOf = async (channel: string) => {
    if (!info.has(channel)) info.set(channel, (await slack(ctx, 'conversations.info', {channel}).catch(() => ({}))).channel ?? {});
    return info.get(channel);
  };
  if (groupChats === 'all') {
    for (const group of (await groupDms(ctx, state)).slice(0, 50)) {
      const latest = (await infoOf(group.id)).latest;
      if (!latest?.ts || ms(latest.ts) <= floor || seen[itemId(group.id, latest.ts)]) continue;
      const unit: Unit = units.get(group.id) ?? {key: group.id, channel: group.id, kind: 'mpim', name: group.name, hits: new Map()};
      unit.scan = true;
      units.set(group.id, unit);
    }
  }

  // Read the conversations and threads, newest first; anything past the limit waits for the next check.
  const newest = (unit: Unit) => Math.max(0, ...[...unit.hits.keys()].map(ms));
  const ordered = [...units.values()].sort((a, b) => newest(b) - newest(a));
  const due = ordered.slice(0, MAX_UNITS);
  type Found = {unit: Unit; message: any; earlier: any[]; root?: any; hit?: Hit};
  const found: Found[] = [];
  for (const unit of due) {
    let messages: any[] = [];
    try {
      messages = (await readUnit(ctx, unit)).filter(realMessage);
    } catch (error: any) {
      if (/limiting requests|no longer valid/.test(String(error?.message))) throw error;
      ctx.log(`Slack conversation not read: ${error?.message ?? error}`);
    }
    // A scanned group DM takes every new message; others take the messages the searches found.
    const wanted = new Map(unit.hits);
    if (unit.scan) {
      for (const message of messages) {
        const reply = message.thread_ts && message.thread_ts !== message.ts;
        if (ms(message.ts) > floor && !reply && !wanted.has(message.ts)) wanted.set(message.ts, undefined);
      }
    }
    for (const [ts, hit] of wanted) {
      const key = itemId(unit.channel, ts);
      if (seen[key]) continue;
      seen[key] = ms(ts);
      const at = messages.findIndex(message => message.ts === ts);
      const message = at >= 0 ? messages[at] : hit && {ts, user: hit.user, username: hit.username, text: hit.text};
      if (!message || !realMessage(message) || message.user === me.id) continue;
      const earlier = at >= 0 ? messages.slice(0, at) : [];
      const mentioned = mentions(message.text, me.id);
      if (unit.kind === 'mpim' && groupChats !== 'all' && !mentioned) continue;
      if (!direct(unit.kind)) {
        // In a channel: an @mention, or a reply in a thread the owner started or wrote in.
        const myThread = !!unit.thread && earlier.some(m => m.user === me.id);
        if (!(mentioned || (channels === 'mentions-replies' && myThread))) continue;
      }
      found.push({unit, message, earlier, root: unit.thread ? messages[0] : undefined, hit});
    }
  }

  await lookUpUsers(ctx, users, found.flatMap(({message, earlier}) => [...idsIn(message), ...earlier.slice(-4).flatMap(idsIn)]));
  const name = (id: string) => users[id]?.name;
  const readBefore: Record<string, string> = {};
  const items: FeedItem[] = [];
  for (const {unit, message, earlier, root, hit} of found) {
    const author = authorOf(message, name);
    const channelName = unit.name.replace(/^#/, '');
    const isChannel = !direct(unit.kind);
    let read: boolean | undefined;
    if (!unit.thread || direct(unit.kind)) {
      const lastRead = (await infoOf(unit.channel)).last_read;
      if (typeof lastRead === 'string' && Number(lastRead) > 0) {
        if (direct(unit.kind)) readBefore[unit.channel] = iso(lastRead);
        read = ms(message.ts) <= ms(lastRead);
      }
    }
    const subject = isChannel ? textOf(root ?? message, name).split('\n')[0].slice(0, 80) : '';
    const item: FeedItem = {
      id: itemId(unit.channel, message.ts),
      group: direct(unit.kind) ? unit.channel : `${unit.channel}:${unit.thread ?? message.ts}`,
      title: unit.kind === 'im' ? author : unit.kind === 'mpim' ? groupName(unit.name, me.handle) : subject || `#${channelName}`,
      place: unit.kind === 'im' ? 'Direct message' : unit.kind === 'mpim' ? 'Group DM' : `${me.team} › #${channelName}`,
      author,
      text: textOf(message, name),
      time: iso(message.ts),
      url: hit?.permalink ?? permalink(me, unit.channel, message.ts, unit.thread),
      context:
        earlier
          .slice(-4)
          .map(m => `${authorOf(m, name)}: ${textOf(m, name).slice(0, 600)}`)
          .join('\n') || undefined,
      ...(read === undefined ? {} : {read}),
    };
    const images = await imagesOf(ctx, message);
    if (images.length) item.images = images;
    items.push(item);
  }

  const kept = Object.entries(users).sort((a, b) => b[1].at - a[1].at).slice(0, 500);
  const complete = due.length === ordered.length;
  return {
    items,
    readBefore,
    // When some conversations wait for the next check, keep the window open so they are still found.
    state: {...state, since: complete ? new Date(started).toISOString() : state.since, seen, users: Object.fromEntries(kept)},
  };
}

// Agent tools: plain text for the model, one message per block with the ids needed to read further.

const stamp = (ts: string) => (ts ? iso(ts).slice(0, 16).replace('T', ' ') + 'Z' : '');
const clamp = (value: unknown, low: number, high: number, fallback: number) =>
  Number.isFinite(Number(value)) ? Math.min(high, Math.max(low, Math.round(Number(value)))) : fallback;

async function namesFor(ctx: ModuleContext, messages: any[]) {
  const users: Record<string, {name: string; at: number}> = {};
  await lookUpUsers(ctx, users, messages.flatMap(idsIn));
  return (id: string) => users[id]?.name;
}

const where = (channel: any) => (channel?.is_im ? 'a direct message' : channel?.is_mpim ? 'a group DM' : `#${channel?.name ?? 'channel'}`);

async function searchMessages(ctx: ModuleContext, input: Record<string, any>) {
  const query = String(input.query ?? '').trim();
  if (!query) throw new Error('query is required.');
  const data = await slack(ctx, 'search.messages', {query, count: clamp(input.limit, 1, 25, 10), sort: 'score'});
  const matches: any[] = data.messages?.matches ?? [];
  if (!matches.length) return `No Slack messages match "${query}".`;
  const name = await namesFor(ctx, matches);
  const blocks = matches.map((match, index) => {
    const thread = threadOf(match.permalink, match.ts);
    return [
      `${index + 1}. ${stamp(match.ts)} ${authorOf(match, name)} in ${where(match.channel)}`,
      `   ${textOf(match, name).replace(/\s+/g, ' ').slice(0, 400)}`,
      `   channel_id=${match.channel?.id} ts=${match.ts}${thread ? ` thread_ts=${thread}` : ''}`,
      match.permalink ? `   link: ${match.permalink}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  });
  return `${data.messages?.total ?? matches.length} matches for "${query}"; showing ${matches.length}:\n\n${blocks.join('\n\n')}`;
}

/** The owner's direct and group DMs with people still in the workspace, each with a label naming who it is with. */
async function dmList(ctx: ModuleContext) {
  const [auth, list] = await Promise.all([slack(ctx, 'auth.test'), myConversations(ctx, 'im,mpim')]);
  const live = list.filter(conversation => !conversation.gone);
  const name = await namesFor(ctx, live.filter(c => c.im && c.user).map(c => ({user: c.user})));
  return {
    name,
    dms: live.map(conversation => ({
      ...conversation,
      label: conversation.im ? `direct message with ${(conversation.user && name(conversation.user)) ?? 'someone'}` : groupName(conversation.name, String(auth.user ?? '')).replace(/^Group DM/, 'group DM'),
    })),
  };
}

async function listChats(ctx: ModuleContext, input: Record<string, any>) {
  const filter = String(input.filter ?? '').trim().toLowerCase();
  const {dms, name} = await dmList(ctx);
  const matching = dms.filter(dm => !filter || dm.label.toLowerCase().includes(filter)).slice(0, 30);
  // Slack's list has no activity order, so each conversation's latest message is read to sort them.
  const withLatest = [];
  for (const dm of matching) {
    const latest = (await slack(ctx, 'conversations.info', {channel: dm.id}).catch(() => ({}))).channel?.latest;
    if (latest?.ts) withLatest.push({dm, latest});
  }
  if (!withLatest.length) return `No direct messages${filter ? ` matching "${input.filter}"` : ''}.`;
  const authors = await namesFor(ctx, withLatest.map(({latest}) => latest));
  const nameOf = (id: string) => name(id) ?? authors(id);
  return withLatest
    .sort((a, b) => ms(b.latest.ts) - ms(a.latest.ts))
    .map(({dm, latest}) => `- ${dm.label}\n  channel_id=${dm.id}\n  latest: ${stamp(latest.ts)} ${authorOf(latest, nameOf)}: ${textOf(latest, nameOf).replace(/\s+/g, ' ').slice(0, 160)}`)
    .join('\n');
}

const messageLine = (message: any, name: (id: string) => string | undefined) =>
  `${stamp(message.ts)} ${authorOf(message, name)}: ${textOf(message, name)}${message.reply_count ? `\n  [thread: ${message.reply_count} replies, thread_ts=${message.ts}]` : ''}`;

async function readConversation(ctx: ModuleContext, input: Record<string, any>) {
  let channel = String(input.channel_id ?? '').trim();
  let label = channel;
  if (channel.startsWith('#')) {
    const wanted = channel.slice(1).toLowerCase();
    const match = (await myConversations(ctx, 'public_channel,private_channel')).find(c => c.name.toLowerCase() === wanted);
    if (!match) return `You are not in a channel named ${channel}. Try slack_search.`;
    channel = match.id;
  } else if (!channel) {
    const person = String(input.person ?? '').trim().toLowerCase();
    if (!person) throw new Error('Give channel_id or person.');
    const pick = (await dmList(ctx)).dms.find(dm => dm.im && dm.label.toLowerCase().includes(person));
    if (!pick) return `No direct message with "${input.person}". Try slack_search with their name.`;
    channel = pick.id;
    label = pick.label;
  }
  const limit = clamp(input.limit, 1, 50, 25);
  const data = await slack(ctx, 'conversations.history', {channel, limit});
  const messages = (data.messages ?? []).filter(realMessage).reverse();
  if (!messages.length) return `No messages in ${label}.`;
  const name = await namesFor(ctx, messages);
  return `Last ${messages.length} messages in ${label} (channel_id=${channel}), oldest first. Thread replies are read with slack_read_thread.\n\n${messages.map((m: any) => messageLine(m, name)).join('\n\n')}`;
}

async function readThread(ctx: ModuleContext, input: Record<string, any>) {
  let channel = String(input.channel_id ?? '').trim();
  let ts = String(input.ts ?? '').trim();
  if (input.link) {
    const parsed = parseLink(String(input.link));
    if (!parsed) throw new Error('That is not a Slack message link.');
    ({channel, thread: ts} = parsed);
  }
  if (!channel || !ts) throw new Error('Give link, or channel_id and ts.');
  const data = await slack(ctx, 'conversations.replies', {channel, ts, limit: 100});
  const [root, ...replies] = (data.messages ?? []).filter(realMessage);
  if (!root) return 'No messages in that thread.';
  const name = await namesFor(ctx, [root, ...replies]);
  return `${messageLine({...root, reply_count: 0}, name)}\n\n${replies.length} replies:\n\n${replies.map((m: any) => messageLine(m, name)).join('\n\n') || '(none)'}`;
}

export default defineModule({
  tools: {
    slack_search: searchMessages,
    slack_recent_chats: listChats,
    slack_read_conversation: readConversation,
    slack_read_thread: readThread,
  },
  feeds: {
    inbox: {list: inbox},
  },
});
