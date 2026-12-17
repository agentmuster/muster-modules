import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createTestContext} from '@agentmuster/module-sdk/testing';
import slackModule, {groupName, mrkdwnToText, parseLink, threadOf} from '../index.ts';

test("Slack's markup becomes readable text", () => {
  const names: Record<string, string> = {U1: 'Dana Reyes'};
  assert.equal(
    mrkdwnToText('Hi <@U1>, see <#C9|release> and <https://acme.test/x|the report> or <https://acme.test/y>. <!here> &amp; <mailto:sam@acme.test|sam@acme.test> &lt;3', id => names[id]),
    'Hi @Dana Reyes, see #release and the report (https://acme.test/x) or https://acme.test/y. @here & sam@acme.test <3',
  );
  assert.equal(mrkdwnToText('<@U2> <!subteam^S1|@oncall> <!date^1700000000^{date}|Nov 14>'), '@someone @oncall Nov 14');
});

test('message links, threads and group DM names are read', () => {
  assert.deepEqual(parseLink('https://acme.slack.com/archives/C123/p1700000000123456?thread_ts=1699999999.000100&cid=C123'), {
    channel: 'C123',
    ts: '1700000000.123456',
    thread: '1699999999.000100',
  });
  assert.equal(parseLink('https://acme.slack.com/archives/C123/p1700000000123456')!.thread, '1700000000.123456');
  assert.equal(parseLink('not a link'), undefined);
  assert.equal(threadOf('https://acme.slack.com/archives/C1/p1700000001000000?thread_ts=1700000000.000000&cid=C1', '1700000001.000000'), '1700000000.000000');
  assert.equal(threadOf('https://acme.slack.com/archives/C1/p1700000001000000', '1700000001.000000'), undefined);
  assert.equal(groupName('mpdm-alex--dana--sam-1', 'alex'), 'Group DM with dana, sam');
});

/** A fake Slack workspace, answered through the Composio connector. */
function workspace(settings: Record<string, any> = {}, options: {rateLimit?: boolean; dmSearchSkipsGroups?: boolean} = {}) {
  const now = Date.now();
  const ts = (minutes: number) => ((now - minutes * 60_000) / 1000).toFixed(6);
  const people: Record<string, {name: string; handle: string}> = {
    U0ALEX: {name: 'Alex', handle: 'alex'},
    U0DANA: {name: 'Dana Reyes', handle: 'dana'},
    U0PRIYA: {name: 'Priya', handle: 'priya'},
    U0SAM: {name: 'Sam', handle: 'sam'},
  };
  const channels: Record<string, any> = {
    D0DANA: {id: 'D0DANA', name: 'U0DANA', user: 'U0DANA', is_im: true},
    D0GONE: {id: 'D0GONE', name: 'U0GONE', user: 'U0GONE', is_im: true, is_user_deleted: true},
    G0GROUP: {id: 'G0GROUP', name: 'mpdm-alex--dana--sam-1', is_mpim: true, is_private: true},
    C0REL: {id: 'C0REL', name: 'release', is_channel: true},
    C0OPS: {id: 'C0OPS', name: 'ops', is_channel: true},
  };
  const m = (channel: string, id: string, user: string, text: string, minutes: number, extra: any = {}) => ({channel, id, ts: ts(minutes), user, text, type: 'message', ...extra});
  const relRoot = m('C0REL', 'r1', 'U0ALEX', 'Release notes draft\nfor 2581', 180);
  const opsRoot = m('C0OPS', 'o1', 'U0PRIYA', 'Deploy plan', 120);
  const all = [
    m('D0DANA', 'd1', 'U0DANA', 'Can you look at the failed sync?', 50),
    m('D0DANA', 'd2', 'U0ALEX', 'On it', 45),
    m('D0DANA', 'd3', 'U0DANA', 'this one', 40, {
      files: [
        {name: 'shot.png', mimetype: 'image/png', size: 2000, url_private_download: 'https://files.slack.com/files-pri/T1-F1/download/shot.png'},
        {name: 'broken.png', mimetype: 'image/png', size: 2000, url_private_download: 'https://files.slack.com/files-pri/T1-F2/download/broken.png'},
        {name: 'notes.pdf', mimetype: 'application/pdf', size: 2000, url_private_download: 'https://files.slack.com/files-pri/T1-F3/download/notes.pdf'},
      ],
    }),
    m('D0DANA', 'joined', 'U0DANA', 'joined', 41, {subtype: 'channel_join'}),
    m('G0GROUP', 'g1', 'U0SAM', 'Lunch?', 30),
    m('G0GROUP', 'g2', 'U0DANA', '<@U0ALEX> can we ship 2581 tonight?', 25),
    relRoot,
    m('C0REL', 'r2', 'U0DANA', 'Looks good, one question', 20, {thread_ts: relRoot.ts}),
    opsRoot,
    m('C0OPS', 'o2', 'U0SAM', '+1', 15, {thread_ts: opsRoot.ts}),
    m('C0OPS', 'o3', 'U0DANA', '<@U0ALEX> please check the alert <https://status.acme.test|status page>', 10),
  ];
  const byId = (id: string) => all.find(x => x.id === id)!;
  const link = (x: any) => `https://acme.slack.com/archives/${x.channel}/p${x.ts.replace('.', '')}${x.thread_ts && x.thread_ts !== x.ts ? `?thread_ts=${x.thread_ts}&cid=${x.channel}` : ''}`;
  const match = (x: any) => ({channel: channels[x.channel], ts: x.ts, user: x.user, username: people[x.user].handle, text: x.text, permalink: link(x)});
  const newestFirst = (list: any[]) => list.slice().sort((a, b) => Number(b.ts) - Number(a.ts));
  const searches: Record<string, string[]> = {
    'is:dm': options.dmSearchSkipsGroups ? ['d1', 'd2', 'd3'] : ['d1', 'd2', 'd3', 'g1', 'g2'],
    '<@U0ALEX>': ['g2', 'o3'],
    // A reply in someone else's thread too: the module keeps only replies in threads the owner is in.
    'is:thread': ['r2', 'o2'],
  };
  const calls: string[] = [];
  const ctx = createTestContext({
    settings: {groupChats: 'mentions', channels: 'mentions-replies', lookbackDays: 2, ...settings},
    network: ['slack.com', 'files.slack.com'],
    composio(url, call) {
      assert.equal(call.toolkit, 'slack');
      const u = new URL(url);
      if (u.host === 'files.slack.com') {
        if (!call.binary) throw new Error('pictures must be fetched as files');
        if (u.pathname.includes('broken')) throw new Error('No file from files.slack.com: status 404');
        return {contentType: 'image/png', size: 8, data: Buffer.from('fake png').toString('base64')};
      }
      const method = u.pathname.replace('/api/', '');
      const p = Object.fromEntries(u.searchParams);
      calls.push(method);
      if (options.rateLimit && method === 'search.messages') return {ok: false, error: 'ratelimited'};
      switch (method) {
        case 'auth.test':
          return {ok: true, user_id: 'U0ALEX', user: 'alex', team: 'Acme', url: 'https://acme.slack.com/'};
        case 'search.messages': {
          const key = Object.keys(searches).find(prefix => p.query.startsWith(prefix));
          if (!key) return {ok: true, messages: {total: 0, matches: [], paging: {pages: 0}}};
          const matches = newestFirst(searches[key].map(byId)).map(match);
          return {ok: true, messages: {total: matches.length, matches, paging: {pages: 1}}};
        }
        case 'conversations.history': {
          let list = all.filter(x => x.channel === p.channel && (!x.thread_ts || x.thread_ts === x.ts));
          if (p.latest) list = list.filter(x => Number(x.ts) <= Number(p.latest));
          return {ok: true, messages: newestFirst(list).slice(0, Number(p.limit ?? 100))};
        }
        case 'conversations.replies': {
          const list = all.filter(x => x.channel === p.channel && (x.ts === p.ts || x.thread_ts === p.ts));
          return {ok: true, messages: list.slice().sort((a, b) => Number(a.ts) - Number(b.ts))};
        }
        case 'conversations.info': {
          const latest = newestFirst(all.filter(x => x.channel === p.channel))[0];
          const lastRead = p.channel === 'D0DANA' ? byId('d1').ts : '0000000000.000000';
          return {ok: true, channel: {...channels[p.channel], last_read: lastRead, latest: latest && {ts: latest.ts, user: latest.user, text: latest.text}}};
        }
        case 'users.info':
          return people[p.user] ? {ok: true, user: {id: p.user, name: people[p.user].handle, profile: {display_name: people[p.user].name}}} : {ok: false, error: 'user_not_found'};
        case 'users.conversations':
          return {ok: true, channels: Object.values(channels).filter(c => (p.types.includes('mpim') && c.is_mpim) || (p.types.includes('im') && c.is_im) || (p.types.includes('public_channel') && c.is_channel))};
      }
      throw new Error('Unexpected Slack call ' + method);
    },
  });
  return {ctx, ts: (id: string) => byId(id).ts, calls};
}

test('the Inbox feed keeps DMs, @mentions and replies in my threads, and skips the rest', async () => {
  const {ctx, ts} = workspace();
  const result = await slackModule.feeds!.inbox.list(ctx, null);
  const byId = Object.fromEntries(result.items.map(item => [item.id, item]));
  assert.deepEqual(Object.keys(byId).sort(), ['C0OPS-' + ts('o3'), 'C0REL-' + ts('r2'), 'D0DANA-' + ts('d1'), 'D0DANA-' + ts('d3'), 'G0GROUP-' + ts('g2')].sort(),
    'not my own reply, the join, the group DM message without a mention, or a reply in a thread I am not in');

  const shot = byId['D0DANA-' + ts('d3')];
  assert.equal(shot.title, 'Dana Reyes');
  assert.equal(shot.place, 'Direct message');
  assert.equal(shot.text, 'this one\n[file: shot.png, broken.png, notes.pdf]');
  assert.deepEqual(shot.images, [{data: Buffer.from('fake png').toString('base64'), mimeType: 'image/png'}], 'the picture is fetched; a failed one and the PDF are left out');
  assert.equal(shot.context, 'Dana Reyes: Can you look at the failed sync?\nAlex: On it', 'my reply is context, not an item');
  assert.equal(shot.group, 'D0DANA');
  assert.equal(shot.read, false);
  assert.equal(byId['D0DANA-' + ts('d1')].read, true, 'read in Slack, read in Muster');
  assert.equal(result.readBefore!.D0DANA, new Date(Number(ts('d1')) * 1000).toISOString());

  const group = byId['G0GROUP-' + ts('g2')];
  assert.equal(group.title, 'Group DM with dana, sam');
  assert.equal(group.text, '@Alex can we ship 2581 tonight?');

  const alert = byId['C0OPS-' + ts('o3')];
  assert.equal(alert.place, 'Acme › #ops');
  assert.equal(alert.text, '@Alex please check the alert status page (https://status.acme.test)');
  assert.equal(alert.group, `C0OPS:${ts('o3')}`, 'a channel message starts its own thread');

  const reply = byId['C0REL-' + ts('r2')];
  assert.equal(reply.title, 'Release notes draft', 'a thread is named after its first line');
  assert.equal(reply.group, `C0REL:${ts('r1')}`);
  assert.equal(reply.context, 'Alex: Release notes draft\nfor 2581');
  assert.match(reply.url!, /\/archives\/C0REL\/p\d+\?thread_ts=/);

  assert(result.state.since, 'the next check starts from this one');
  const again = await slackModule.feeds!.inbox.list(ctx, result.state);
  assert.equal(again.items.length, 0, 'nothing is reported twice, though each check looks back an hour');
});

test('"every message" takes group DMs whole; channel settings narrow what channels add', async () => {
  const every = await slackModule.feeds!.inbox.list(workspace({groupChats: 'all'}).ctx, null);
  assert.equal(every.items.filter(item => item.group === 'G0GROUP').length, 2);
  // If Slack's DM search leaves group DMs out, each group DM's latest message still brings them in.
  const scanned = await slackModule.feeds!.inbox.list(workspace({groupChats: 'all'}, {dmSearchSkipsGroups: true}).ctx, null);
  assert.deepEqual(scanned.items.filter(item => item.group === 'G0GROUP').map(item => item.text).sort(), ['@Alex can we ship 2581 tonight?', 'Lunch?']);

  const mentionsOnly = await slackModule.feeds!.inbox.list(workspace({channels: 'mentions'}).ctx, null);
  assert.deepEqual(mentionsOnly.items.filter(item => item.place?.startsWith('Acme')).map(item => item.title), ['@Alex please check the alert status page (https://status.acme.test)']);

  const off = workspace({channels: 'off'});
  const none = await slackModule.feeds!.inbox.list(off.ctx, null);
  assert.equal(none.items.filter(item => item.place?.startsWith('Acme')).length, 0);
  assert.equal(none.items.filter(item => item.group === 'G0GROUP').length, 1, 'group DM @mentions still count with channels off');
});

test('looking back 0 days starts from now, so older messages never reach the Inbox', async () => {
  const fresh = await slackModule.feeds!.inbox.list(workspace({lookbackDays: 0}).ctx, null);
  assert.equal(fresh.items.length, 0);
  assert(fresh.state.since);
});

test('a rate limit or a missing connector fails the check with a reason', async () => {
  await assert.rejects(slackModule.feeds!.inbox.list(workspace({}, {rateLimit: true}).ctx, null), /limiting requests/);
  await assert.rejects(slackModule.feeds!.inbox.list(createTestContext({settings: {}}), null), /composio/);
});

test('agent tools search and read Slack with ids to follow up', async () => {
  const {ctx, ts} = workspace();
  const found = await slackModule.tools!.slack_search(ctx, {query: 'is:dm alert'});
  assert.match(found, /^5 matches for "is:dm alert"; showing 5:/);
  assert.match(found, /Dana Reyes in a direct message\n {3}this one\n/);
  assert.match(found, /Dana Reyes in a group DM\n {3}@Alex can we ship 2581 tonight\?/, 'mentions show names, not ids');
  assert.match(found, /channel_id=D0DANA ts=\d+\.\d+\n {3}link: https:\/\/acme\.slack\.com\/archives\/D0DANA\//);

  const thread = await slackModule.tools!.slack_read_thread(ctx, {link: `https://acme.slack.com/archives/C0REL/p${ts('r2').replace('.', '')}?thread_ts=${ts('r1')}&cid=C0REL`});
  assert.match(thread, /Alex: Release notes draft\nfor 2581\n\n1 replies:\n\n.* Dana Reyes: Looks good, one question$/);

  const chats = await slackModule.tools!.slack_recent_chats(ctx, {filter: 'dana'});
  assert.match(chats, /^- group DM with dana, sam\n {2}channel_id=G0GROUP/);
  assert.match(chats, /- direct message with Dana Reyes\n {2}channel_id=D0DANA\n {2}latest: .* Dana Reyes: this one/);

  assert(!(await slackModule.tools!.slack_recent_chats(ctx, {})).includes('D0GONE'), 'DMs with people who left are not listed');

  const dm = await slackModule.tools!.slack_read_conversation(ctx, {person: 'dana'});
  assert.match(dm, /^Last 3 messages in direct message with Dana Reyes \(channel_id=D0DANA\)/);
  const channel = await slackModule.tools!.slack_read_conversation(ctx, {channel_id: '#ops'});
  assert.match(channel, /^Last 2 messages in #ops \(channel_id=C0OPS\).*\n\n.* Priya: Deploy plan\n\n.* Dana Reyes: @Alex please check the alert/s);
});
