import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createTestContext} from '@agentmuster/module-sdk/testing';
import outlook, {htmlToText, isBulk, skipReason, skipped, skipList} from '../index.ts';

test('email HTML becomes readable text without styles', () => {
  assert.equal(
    htmlToText('<html><head><style>p{color:red}</style></head><body><p>Hi Alex,</p><p>can you check&nbsp;this &amp; that?</p><!-- x --><ul><li>one</li></ul></body></html>'),
    'Hi Alex,\ncan you check this & that?\n• one',
  );
  assert.equal(htmlToText('<p>Assets attached.</p><p>\u00a0</p><p>&nbsp;</p><p>\u00a0</p><p>Thanks,</p>'), 'Assets attached.\n\nThanks,', 'blank lines of non-breaking spaces collapse');
});

test('bulk mail, automatic replies, own mail and listed senders stay out', () => {
  const me = {emails: ['alex@acme.example'], name: 'Alex'};
  const mail = (from: string, extra: any = {}) => ({from: {emailAddress: {address: from}}, subject: 'Hello', internetMessageHeaders: [], ...extra});
  const headers = (name: string, value: string) => ({internetMessageHeaders: [{name, value}]});
  assert.equal(skipReason(mail('dana@acme.example'), me, {}), undefined);
  assert.equal(skipReason(mail('alex@acme.example'), me, {}), 'sent by the owner');
  assert.equal(skipReason(mail('news@letters.example', headers('List-Unsubscribe', '<mailto:x>')), me, {}), 'bulk');
  assert.equal(skipReason(mail('news@letters.example', headers('List-Unsubscribe', '<mailto:x>')), me, {bulk: 'include'}), undefined);
  assert.equal(skipReason(mail('dana@acme.example', headers('Auto-Submitted', 'auto-replied')), me, {}), 'automatic reply');
  assert.equal(skipReason(mail('dana@acme.example', {subject: 'Automatic reply: Hello'}), me, {}), 'automatic reply');
  assert.equal(skipReason(mail('dana@acme.example', {isDraft: true}), me, {}), 'draft');
  assert(isBulk(mail('x@y.example', headers('Precedence', 'bulk'))));
  const list = skipList('alerts@bank.example, @cards.example\nnoise.example');
  assert.deepEqual(list, ['alerts@bank.example', 'cards.example', 'noise.example']);
  assert(skipped('alerts@bank.example', list));
  assert(!skipped('person@bank.example', list), 'an address skips only that address');
  assert(skipped('a@mail.noise.example', list), 'a domain covers its subdomains');
  assert(!skipped('a@notnoise.example', list));
});

/** A fake mailbox behind Microsoft Graph, through the Composio connector. */
function mailbox() {
  const now = Date.now();
  const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const person = (address: string, name: string) => ({emailAddress: {address, name}});
  const dana = person('dana@acme.example', 'Dana Reyes');
  const alex = person('alex@acme.example', 'Alex');
  const inbox: any[] = [
    {id: 'n1', conversationId: 'c-news', subject: 'Weekly digest', from: person('news@letters.example', 'Letters'), receivedDateTime: at(50),
      internetMessageHeaders: [{name: 'List-Unsubscribe', value: '<mailto:u>'}], uniqueBody: {contentType: 'html', content: '<p>news</p>'}},
    {id: 'm1', conversationId: 'c-export', subject: 'Nightly export failed', from: dana, toRecipients: [alex], receivedDateTime: at(40), isRead: true,
      webLink: 'https://outlook.office365.com/owa/?ItemID=m1', hasAttachments: true, internetMessageHeaders: [],
      uniqueBody: {contentType: 'html', content: '<p>The export is missing 64 accounts.</p><img src="cid:logo">'}},
    {id: 'm3', conversationId: 'c-export', subject: 'RE: Nightly export failed', from: dana, toRecipients: [person('team@acme.example', 'Team')], ccRecipients: [person('alex@old.example', 'Alex')], receivedDateTime: at(10),
      internetMessageHeaders: [], uniqueBody: {contentType: 'html', content: '<p>Still failing today.</p>'}},
  ];
  const sent = {id: 'm2', conversationId: 'c-export', from: alex, receivedDateTime: at(30), uniqueBody: {contentType: 'html', content: '<p>Looking now.</p>'}};
  const attachments: Record<string, any[]> = {
    m1: [
      {id: 'a1', name: 'screenshot.png', contentType: 'image/png', size: 50_000, isInline: false},
      {id: 'a2', name: 'logo.png', contentType: 'image/png', size: 2_000, isInline: true},
      {id: 'a3', name: 'export.sql', contentType: 'application/octet-stream', size: 900, isInline: false},
    ],
  };
  const ctx = createTestContext({
    settings: {inbox: 'focused', bulk: 'skip', skipSenders: '', otherAddresses: 'alex@old.example', lookbackDays: 2},
    network: ['graph.microsoft.com'],
    composio(url, call) {
      assert.equal(call.toolkit, 'outlook');
      const route = decodeURIComponent(url.replace('https://graph.microsoft.com/v1.0', ''));
      if (route.startsWith('/me?')) return {mail: 'Alex@acme.example', proxyAddresses: ['SMTP:Alex@acme.example', 'smtp:alex@acme.onmicrosoft.example', 'x500:/o=x'], displayName: 'Alex'};
      if (route.startsWith('/me/mailFolders/inbox/messages')) {
        assert.match(route, /inferenceClassification eq 'focused'/);
        const since = /receivedDateTime ge (\S+)/.exec(route)![1];
        return {value: inbox.filter(m => Date.parse(m.receivedDateTime) >= Date.parse(since))};
      }
      const attachment = /^\/me\/messages\/([^/]+)\/attachments\/([^/?]+)$/.exec(route);
      if (attachment) {
        assert.equal(attachment[2], 'a1', 'only the screenshot is downloaded');
        return {contentBytes: Buffer.from('fake png').toString('base64')};
      }
      const list = /^\/me\/messages\/([^/]+)\/attachments\?/.exec(route);
      if (list) return {value: attachments[list[1]] ?? []};
      if (route.startsWith('/me/messages?$filter=conversationId')) return {value: [...inbox, sent].filter(m => m.conversationId === 'c-export')};
      throw new Error('unexpected route ' + route);
    },
  });
  return {ctx, inbox, at, dana};
}

test('the inbox feed brings mail people sent, with its conversation and screenshots', async () => {
  const {ctx, inbox, at, dana} = mailbox();
  const first = await outlook.feeds!.inbox.list(ctx, undefined);
  assert.deepEqual(first.items.map(item => item.id), ['m1', 'm3'], 'the newsletter is left out');
  const [opened, reply] = first.items;
  assert.equal(opened.group, 'c-export');
  assert.equal(opened.place, 'Email to you');
  assert.equal(opened.read, true);
  assert.equal(opened.text, 'The export is missing 64 accounts.\n\n[attachments: screenshot.png, export.sql]');
  assert.deepEqual(opened.images, [{data: Buffer.from('fake png').toString('base64'), mimeType: 'image/png'}]);
  assert.equal(reply.place, 'Email, you in CC', 'an address from the setting counts as the owner\'s');
  assert.equal(reply.context, 'Dana Reyes: The export is missing 64 accounts.\nAlex: Looking now.', 'the owner\'s reply is in the context');

  // The next check starts from the last message and does not repeat it.
  const second = await outlook.feeds!.inbox.list(ctx, first.state);
  assert.deepEqual(second.items, []);
  inbox.push({id: 'm4', conversationId: 'c-new', subject: 'Can you review PR 12?', from: dana, toRecipients: [{emailAddress: {address: 'alex@acme.example'}}],
    receivedDateTime: at(1), internetMessageHeaders: [], uniqueBody: {contentType: 'text', content: 'Small one.'}});
  const third = await outlook.feeds!.inbox.list(ctx, second.state);
  assert.deepEqual(third.items.map(item => [item.id, item.text]), [['m4', 'Small one.']]);
});
