import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createTestContext} from '@agentmuster/module-sdk/testing';
import teams, {cardText, htmlToText, parseMessageLink} from '../index.ts';

const GRAPH = 'https://graph.microsoft.com/v1.0';

test('Teams message HTML becomes readable text', () => {
  assert.equal(
    htmlToText('<p>Hi <at id="0">Alex</at>,</p><p>can you check&nbsp;this? <img alt="👍" src="x"></p><ul><li>one</li><li>two &amp; three</li></ul>'),
    'Hi @Alex,\ncan you check this? 👍\n• one\n• two & three',
  );
});

test('message links and adaptive cards are read', () => {
  assert.deepEqual(
    parseMessageLink('https://teams.microsoft.com/l/message/19%3Aabc%40thread.tacv2/1732?groupId=team-1&tenantId=t&parentMessageId=1700&createdTime=1'),
    {container: '19:abc@thread.tacv2', message: '1700', team: 'team-1'},
  );
  assert.equal(parseMessageLink('https://teams.microsoft.com/l/message/19:chat@unq.gbl.spaces/55')!.team, undefined);
  assert.equal(parseMessageLink('not a link'), undefined);
  assert.equal(
    cardText(JSON.stringify({type: 'AdaptiveCard', body: [{type: 'TextBlock', text: 'Production deploying'}, {type: 'FactSet', facts: [{title: 'Build', value: '2582'}]}]})),
    'Production deploying\nBuild: 2582',
  );
});

/** Fake Microsoft Graph answers, through the Composio connector. */
function graph(groupChats = 'mentions') {
  const now = Date.now();
  const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const me = {id: 'me-1', displayName: 'Alex'};
  const message = (id: string, from: string, text: string, minutes: number, mentions: any[] = []) => ({
    id, messageType: 'message', createdDateTime: at(minutes), from: {user: {id: from, displayName: from === 'me-1' ? 'Alex' : 'Dana'}},
    body: {contentType: 'html', content: text}, mentions,
  });
  const chats = [
    {id: 'dm', chatType: 'oneOnOne', webUrl: 'https://teams.microsoft.com/l/chat/dm', lastMessagePreview: {createdDateTime: at(5)}, viewpoint: {lastMessageReadDateTime: at(60)}},
    {id: 'group', chatType: 'group', topic: 'Release planning', webUrl: 'https://teams.microsoft.com/l/chat/group', lastMessagePreview: {createdDateTime: at(3)}},
    {id: 'meeting', chatType: 'meeting', topic: 'Platform sync', webUrl: 'https://teams.microsoft.com/l/chat/meeting', lastMessagePreview: {createdDateTime: at(2)}},
  ];
  const messages: Record<string, any[]> = {
    dm: [
      message('d1', 'dana', 'Can you look at the failed sync?', 5),
      message('d2', 'me-1', 'On it', 4),
      message('d3', 'dana', `<p>this one</p><img src="${GRAPH}/chats/dm/messages/d3/hostedContents/aaa/$value" alt="image"><img src="${GRAPH}/chats/dm/messages/d3/hostedContents/bbb/$value" alt="image"><img src="https://statics.teams.cdn.office.net/evergreen-assets/emoji/smile.png" alt="🙂">`, 4),
    ],
    group: [message('g1', 'dana', 'Lunch?', 4), message('g2', 'dana', '<at id="0">Alex</at> can we ship 2581 tonight?', 3, [{mentioned: {user: {id: 'me-1'}}}])],
    meeting: [message('m1', 'dana', 'Could the report step loop over related records?', 2)],
  };
  return createTestContext({
    settings: {groupChats, channels: 'off', lookbackDays: 2},
    network: ['graph.microsoft.com'],
    composio(url, call) {
      const route = url.replace('https://graph.microsoft.com/v1.0', '');
      if (route.includes('/hostedContents/')) {
        if (!call.binary) throw new Error('pictures must be fetched as files');
        if (route.includes('/bbb/')) return {status: 404, error: {code: 'NotFound'}};
        return {contentType: 'image/png', size: 4, data: Buffer.from('fake png').toString('base64')};
      }
      if (route.startsWith('/me?')) return me;
      if (route.startsWith('/me/chats')) return {value: chats};
      if (route === '/$batch') {
        return {responses: (call.body as any).requests.map((r: any) => {
          const id = decodeURIComponent(/^\/chats\/([^/]+)\/messages/.exec(r.url)![1]);
          return {id: r.id, status: 200, body: {value: messages[id]}};
        })};
      }
      throw new Error('Unexpected Graph call ' + route);
    },
  });
}

test('the Inbox feed keeps direct messages and @mentions from others, and skips the rest', async () => {
  const ctx = graph();
  const result = await teams.feeds!.inbox.list(ctx, null);
  const ids = result.items.map(item => item.id).sort();
  assert.deepEqual(ids, ['d1', 'd3', 'g2'], 'my own reply and the unmentioned group and meeting messages are left out');
  const shot = result.items.find(item => item.id === 'd3')!;
  assert.equal(shot.text, 'this one\nimageimage🙂');
  assert.deepEqual(shot.images, [{data: Buffer.from('fake png').toString('base64'), mimeType: 'image/png'}], 'pasted pictures are fetched; emoji and a failed one are left out');
  assert.equal(result.items.find(item => item.id === 'd1')!.images, undefined);
  const dm = result.items.find(item => item.id === 'd1')!;
  assert.equal(dm.place, 'Direct message');
  assert.equal(dm.read, false);
  assert.equal(result.items.find(item => item.id === 'g2')!.text, '@Alex can we ship 2581 tonight?');
  assert(result.state.since, 'the next check starts from this one');
  const again = await teams.feeds!.inbox.list(ctx, result.state);
  assert.equal(again.items.length, 0, 'nothing is reported twice');
});

test('"every message" takes group and meeting chats whole, not only @mentions', async () => {
  const result = await teams.feeds!.inbox.list(graph('all'), null);
  assert.deepEqual(result.items.map(item => item.id).sort(), ['d1', 'd3', 'g1', 'g2', 'm1']);
  assert.equal(result.items.find(item => item.id === 'm1')!.place, 'Meeting chat');
});

test('Graph is reached only through the Composio connector', async () => {
  const ctx = createTestContext({settings: {}});
  await assert.rejects(teams.feeds!.inbox.list(ctx, null), /composio/);
});
