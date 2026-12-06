import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createTestContext} from '@agentmuster/module-sdk/testing';
import tickets, {imageSources} from '../index.ts';

const ME = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-8888-4777-8666-555555555555';
const now = Date.now();
const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
const PNG = Buffer.from('fake png').toString('base64');

const ticket = (id: string, number: string, title: string, hours: number, description = '<p>The nightly export is missing 64 accounts.</p>') => ({
  id, seq_id: number,
  field_values: {
    ticket_field0: {value: title}, ticket_field41: {display_value: 'Open'}, ticket_field5: {display_value: 'p2'},
    ticket_field32: {value: ME, display_value: 'Alex Kim'}, ticket_field66: {value: description},
    created_by: {display_value: 'Dana Reyes'}, created_at: {value: ago(hours)},
  },
});
const note = (id: string, on: string, by: string, hours: number, html: string) => ({
  id, seq_id: 'N' + id,
  field_values: {note_fa_field0: {value: html}, created_by: {display_value: by}, created_at: {value: ago(hours)}, reference_values: {value: [on]}},
});

/** A fake Servis.ai GraphQL API: tickets assigned to ME, their notes, and one public screenshot. */
function servis(options: {account?: string; status?: number} = {}) {
  const queries: any[] = [];
  const list = [
    ticket('t-new', 'TIC400123', 'Nightly export missing accounts', 3, '<p>See below</p><img src="https://freeagent-network-public.s3.us-west-2.amazonaws.com/shot/1">'),
    ticket('t-old', 'TIC400100', 'Older ticket', 24 * 10),
  ];
  const notes = [
    note('n1', 't-old', 'Dana Reyes', 1, '<p>Any update on this?</p>'),
    note('n2', 't-old', 'Ticket Bot', 1, '<p>Reminder</p>'),
    note('n3', 't-old', 'Dana Reyes', 24 * 9, '<p>Too old</p>'),
  ];
  const ctx = createTestContext({
    settings: {assignee: '', skipAuthors: 'Ticket Bot', lookbackDays: 2},
    account: options.account ?? ME,
    network: ['freeagent.network', 'freeagent-network-public.s3.us-west-2.amazonaws.com'],
    async fetch(url, init) {
      if (url.includes('amazonaws.com')) return new Response(Buffer.from('fake png'));
      if (options.status) return new Response('{}', {status: options.status});
      const {query, variables} = JSON.parse(String(init?.body));
      queries.push(variables);
      assert(!/getTeamUser/.test(query), 'a signed-in app may not ask who it is');
      let values: any[] = [];
      if (variables.entity === 'ticket') {
        if (variables.filters?.[0]?.field_name === 'ticket_field32') values = variables.filters[0].values[0] === ME ? list : [];
        else values = list.filter(t => t.seq_id === variables.pattern || t.id === variables.filters?.[0]?.values?.[0]);
      }
      if (variables.entity === 'note_fa') values = notes.filter(n => variables.filters[0].values.includes(n.field_values.reference_values.value[0]));
      return new Response(JSON.stringify({data: {listEntityValues: {count: values.length, entity_values: values}}}));
    },
  });
  return {ctx, queries};
}

test('pictures are read from ticket HTML', () => {
  assert.deepEqual(imageSources('<img src="https://a.example/1"><img src="javascript:x"><img src="data:image/png;base64,AA"><img src="https://a.example/1">'), [
    'https://a.example/1',
    'data:image/png;base64,AA',
  ]);
});

test('the feed brings tickets newly assigned to whoever connected, and new notes on their tickets', async () => {
  const {ctx, queries} = servis();
  const first = await tickets.feeds!.mine.list(ctx, undefined);
  assert.deepEqual(first.items.map(item => [item.id, item.place]), [
    ['ticket:t-new', 'Assigned to you'],
    ['note:n1', 'New note on your ticket'],
  ], 'an old ticket, a skipped author and an old note stay out');
  const [assigned, noted] = first.items;
  assert.equal(assigned.title, 'TIC400123 · Nightly export missing accounts');
  assert.equal(assigned.group, 't-new');
  assert.equal(assigned.url, 'https://freeagent.network/ticket/view/t-new');
  assert.deepEqual(assigned.images, [{data: PNG}]);
  assert.equal(noted.group, 't-old', 'a note joins its ticket\'s conversation');
  assert.equal(noted.text, 'Any update on this?');
  assert.deepEqual(queries[0].order, [['updated_at', 'desc']], 'latest activity first, so reassigned tickets are seen');

  const second = await tickets.feeds!.mine.list(ctx, first.state);
  assert.deepEqual(second.items, [], 'nothing is repeated');
});

test('the assignee setting watches someone else; a missing sign-in or a refused one says what to do', async () => {
  const other = servis();
  other.ctx.settings.assignee = OTHER;
  assert.deepEqual((await tickets.feeds!.mine.list(other.ctx, undefined)).items, []);
  assert.equal(other.queries[0].filters[0].values[0], OTHER);

  await assert.rejects(tickets.feeds!.mine.list(servis({account: ''}).ctx, undefined), /Connect Servis.ai again/);
  await assert.rejects(tickets.feeds!.mine.list(servis({status: 401}).ctx, undefined), /refused the sign-in/);
});

test('agents read a ticket with its notes, oldest first', async () => {
  const {ctx} = servis();
  const text = await tickets.tools!.servis_read_ticket(ctx, {ticket: '400100'});
  assert.match(text, /^TIC400100 · Older ticket\nStatus: Open · Priority: p2 · Assignee: Alex Kim/);
  assert(text.indexOf('Too old') < text.indexOf('Any update on this?'), 'oldest first');
  await assert.rejects(async () => tickets.tools!.servis_read_ticket(ctx, {ticket: ''}), /ticket number/);
});
