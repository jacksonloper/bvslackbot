// Runs a whole poll against a real BetterVoting backend, with a fake Slack.
// Not part of `npm test`: it needs a backend to talk to, and it leaves a closed poll behind.
//   BV_API_URL=http://localhost:5001/API npm run test:local-stack
// Set BV_INTEGRATION_ONLY=true when that backend has allowed_submit_types
// (Equal-Vote/bettervoting#1821); the website-vote check below then expects a refusal.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { BvClient } from '../src/bv.ts';
import { onCloseClick, onCreateSubmit, onVoteSubmit, type Deps } from '../src/handlers.ts';
import { Store } from '../src/store.ts';
import { createValues, fakeSlack, voteValues } from './fakes.ts';

const apiUrl = process.env.BV_API_URL;
if (!apiUrl) throw new Error('Set BV_API_URL, e.g. http://localhost:5001/API');
if (/bettervoting\.com/.test(apiUrl)) throw new Error('This leaves test polls behind; point it at a local or staging backend.');
const integrationOnly = process.env.BV_INTEGRATION_ONLY === 'true';

const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const errors: string[] = [];
const bv = new BvClient({ apiUrl, privateKeyPem: privateKey, integrationOnly });
const deps: Deps = { bv, store: new Store(':memory:'), siteUrl: apiUrl.replace(/\/API$/, ''), log: (m, e) => errors.push(`${m}: ${e instanceof Error ? e.message : e}`) };
const { slack, last } = fakeSlack();
const step = (name: string) => console.log(`ok  ${name}`);

const created = await onCreateSubmit(slack, deps, { team_id: 'T1', user_id: 'U1', channel_id: 'C1', values: createValues('Where for lunch?', 'Tacos\nPizza\nSalad') });
assert.equal(created, undefined, `create failed: ${JSON.stringify(created)} ${errors.join('; ')}`);
const id: string = last('chat.update').blocks.at(-1).elements[0].value;
step(`poll created as election ${id}`);

const vote = (user: string, scores: (number | null)[]) => onVoteSubmit(slack, deps, { team_id: 'T1', user_id: user, election_id: id, values: voteValues(scores) });
assert.equal(await vote('U1', [5, 3, null]), undefined, errors.join('; '));
assert.equal(await vote('U2', [1, 5, 0]), undefined, errors.join('; '));
assert.equal(await vote('U3', [4, 5, 2]), undefined, errors.join('; '));
step('three Slack users voted');
assert.match(JSON.stringify(await vote('U1', [0, 0, 5])), /already voted/);
step('a repeat vote is refused');

// someone who found the election on the website, identified by a temp_id cookie
const web = await fetch(`${apiUrl}/Election/${id}/vote`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: 'temp_id=v-someone-on-the-website' },
    body: JSON.stringify({ ballot: { election_id: id, status: 'submitted', date_submitted: Date.now(),
        votes: [{ race_id: deps.store.getPoll('T1', id)!.race_id, scores: [0, 1, 2].map(i => ({ candidate_id: `c-${i}`, score: 5 })) }] } }),
});
if (integrationOnly) {
    assert.equal(web.status, 400, `website vote should be refused, got ${web.status}`);
    step('a vote from the website is refused');
} else {
    console.log(`--  a vote from the website got HTTP ${web.status} (this backend isn't asked to refuse them)`);
}

// a token signed by somebody else's key
const stranger = new BvClient({ apiUrl, privateKeyPem: crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } }).privateKey, integrationOnly });
await assert.rejects(stranger.closePoll(id));
step("another key can't close the poll");

// a voter's token isn't an owner's token
const asVoter = await fetch(`${apiUrl}/Election/${id}/setOpenState`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: `custom_id_token=${bv.signToken(bv.voterId('T1', 'U2'))}` },
    body: JSON.stringify({ open: false, expected_update_date: (await bv.getElection(id)).update_date }),
});
assert.ok(asVoter.status === 401 || asVoter.status === 403, `voter token closing the poll got ${asVoter.status}`);
step("a voter's token can't close the poll");

const early = await fetch(`${apiUrl}/ElectionResult/${id}`, { headers: { Cookie: `custom_id_token=${bv.signToken('bvslackbot')}` } });
assert.equal(early.status, 403, `results while open got ${early.status}`);
step('nobody, the bot included, can read results while the poll is open');

assert.match(String(await onCloseClick(slack, deps, { team_id: 'T1', user_id: 'U2', election_id: id })), /Only <@U1>/);
assert.equal(await onCloseClick(slack, deps, { team_id: 'T1', user_id: 'U1', election_id: id }), undefined, errors.join('; '));
const closed = last('chat.update');
console.log('\n' + closed.blocks[0].text.text + '\n' + closed.blocks[1].elements[0].text + '\n');
assert.match(closed.blocks[0].text.text, /Pizza\* wins/);
step('closed, and the results came back');

const publicResults = await fetch(`${apiUrl}/ElectionResult/${id}`);
assert.equal(publicResults.status, 200);
step('results are public on the website after closing');
assert.match(JSON.stringify(await vote('U4', [5, 5, 5])), /closed/);
assert.deepEqual(errors, []);
console.log('\nall good');
