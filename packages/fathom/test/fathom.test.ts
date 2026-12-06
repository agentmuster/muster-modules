import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createTestContext} from '@agentmuster/module-sdk/testing';
import fathom, {involves, meetingText, ready} from '../index.ts';

const now = Date.now();
const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
const person = (name: string, email: string) => ({name, email});
const alex = person('Alex Kim', 'alex@acme.example');
const dana = person('Dana Reyes', 'dana@acme.example');
const summary = (text: string) => ({template_name: 'general', markdown_formatted: text});

function meeting(id: number, title: string, extra: any = {}) {
  return {
    recording_id: id, title, url: `https://fathom.video/calls/${id}`, created_at: ago(3), recording_end_time: ago(2),
    calendar_invitees_domains_type: 'only_internal', recorded_by: {...dana, team: null}, calendar_invitees: [dana],
    default_summary: summary('## Summary\nWe agreed on the export fix.'), action_items: [], ...extra,
  };
}

test('a meeting is the owner\'s when they were invited, recorded it or got an action item', () => {
  assert(involves(meeting(1, 'Sync', {calendar_invitees: [dana, alex]}), 'alex@acme.example'));
  assert(involves(meeting(2, 'Sync', {recorded_by: alex}), 'alex@acme.example'));
  assert(involves(meeting(3, 'Sync', {action_items: [{description: 'x', assignee: {name: 'Alex', email: 'ALEX@acme.example'}}]}), 'alex@acme.example'));
  assert(!involves(meeting(4, 'Customer call'), 'alex@acme.example'));
  assert(!ready(meeting(5, 'Sync', {action_items: null})));
  assert(!ready(meeting(6, 'Sync', {default_summary: null})));
});

test('the owner\'s open action items come first', () => {
  const text = meetingText(
    meeting(1, 'Acme export', {
      calendar_invitees: [dana, alex],
      action_items: [
        {description: 'Email the export log to Sam', assignee: {name: 'Dana Reyes', email: 'dana@acme.example'}, completed: false, recording_timestamp: '00:03:10'},
        {description: 'Fix the nightly export', assignee: {name: 'Alex Kim', email: 'alex@acme.example'}, completed: false, recording_timestamp: '00:11:16'},
        {description: 'Already done', assignee: {name: 'Alex Kim', email: 'alex@acme.example'}, completed: true},
      ],
    }),
    'alex@acme.example',
  );
  assert.equal(
    text,
    'Action items for you:\n• Fix the nightly export (at 00:11:16)\n\nOther action items:\n• Email the export log to Sam (at 00:03:10) — Dana Reyes\n\n' +
      '## Summary\nWe agreed on the export fix.\n\nInvited: Dana Reyes, Alex Kim',
  );
});

test('the feed brings finished meetings of the owner once, and waits for unfinished ones', async () => {
  const list = [
    meeting(10, 'Acme export', {calendar_invitees: [dana, alex], action_items: [{description: 'Fix it', assignee: alex, completed: false}]}),
    meeting(11, 'Customer call without Alex'),
    meeting(12, 'Planning, still processing', {recorded_by: alex, action_items: null, default_summary: null}),
    meeting(13, 'Old call Fathom never summarized', {recorded_by: alex, recording_end_time: ago(30), action_items: null, default_summary: null}),
  ];
  const seen: string[] = [];
  const ctx = createTestContext({
    settings: {email: 'Alex@acme.example', lookbackDays: 2},
    secrets: {apiKey: 'key-123'},
    network: ['api.fathom.ai'],
    fetch(url, init) {
      seen.push(url);
      assert.equal((init?.headers as any)['X-Api-Key'], 'key-123');
      const page = new URL(url).searchParams.get('cursor');
      // Two pages, to check the cursor is followed.
      const body = page ? {items: list.slice(2), next_cursor: null} : {items: list.slice(0, 2), next_cursor: 'p2'};
      return new Response(JSON.stringify(body), {status: 200, headers: {'content-type': 'application/json'}});
    },
  });
  const first = await fathom.feeds!.meetings.list(ctx, undefined);
  assert.deepEqual(first.items.map(item => item.id), ['10', '13']);
  assert.match(first.items[0].text, /^Action items for you:\n• Fix it/);
  assert.equal(first.items[0].url, 'https://fathom.video/calls/10');
  assert.match(first.items[1].text, /Fathom has not written a summary/);
  assert.equal(seen.length, 2);
  assert.match(seen[0], /include_summary=true&include_action_items=true/);

  // Next check: 10 and 13 are not repeated; 12 has its summary now.
  list[2] = {...list[2], action_items: [], default_summary: summary('Planned the quarter.')};
  const second = await fathom.feeds!.meetings.list(ctx, first.state);
  assert.deepEqual(second.items.map(item => item.id), ['12']);
  const since = new URL(seen[2]).searchParams.get('created_after')!;
  assert(Date.parse(since) < Date.parse(first.state.since) - 24 * 3_600_000, 'looks back far enough for late summaries');
});

test('a missing key or email says where to add it', async () => {
  const ctx = createTestContext({settings: {email: 'alex@acme.example'}, network: ['api.fathom.ai'], fetch: () => new Response('{}')});
  await assert.rejects(fathom.feeds!.meetings.list(ctx, undefined), /Fathom API key/);
  const noEmail = createTestContext({settings: {}, secrets: {apiKey: 'k'}, network: ['api.fathom.ai'], fetch: () => new Response('{}')});
  await assert.rejects(fathom.feeds!.meetings.list(noEmail, undefined), /email you use in Fathom/);
  const refused = createTestContext({settings: {email: 'alex@acme.example'}, secrets: {apiKey: 'k'}, network: ['api.fathom.ai'], fetch: () => new Response('no', {status: 401})});
  await assert.rejects(fathom.feeds!.meetings.list(refused, undefined), /refused the API key/);
});
