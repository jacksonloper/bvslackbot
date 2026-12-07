import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { parseCreateModal, parseVoteModal, esc, voteModal, closedPollMessage } from '../src/blocks.ts';
import { BvClient, OWNER_SUB } from '../src/bv.ts';
import { onCloseClick, onCreateSubmit, onVoteClick, onVoteSubmit, type Deps } from '../src/handlers.ts';
import { Store } from '../src/store.ts';
import { createValues, fakeSlack, voteValues } from './fakes.ts';

const newKey = () => crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

// A pretend BetterVoting that checks what a real one would: the token's signature, who it
// says is acting, and one vote per voter.
function fakeBv() {
    const { privateKey, publicKey } = newKey();
    const elections = new Map<string, any>();
    const requests: { method: string; path: string; sub: string | null; body: any }[] = [];
    const verify = (cookie: string | undefined): string | null => {
        const token = cookie?.match(/custom_id_token=([^;]+)/)?.[1];
        if (!token) return null;
        const [h, p, s] = token.split('.');
        assert.equal(JSON.parse(Buffer.from(h, 'base64url').toString()).alg, 'RS256');
        assert.ok(crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s, 'base64url')), 'signature verifies');
        const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
        assert.ok(claims.exp - claims.iat <= 300, 'token is short-lived');
        return claims.sub;
    };
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    const fetchImpl = (async (url: string, init: any) => {
        const path = new URL(url).pathname.replace(/^\/API/, '');
        const sub = verify(init.headers?.Cookie);
        const body = init.body ? JSON.parse(init.body) : undefined;
        requests.push({ method: init.method, path, sub, body });
        if (init.method === 'POST' && path === '/Elections') {
            const election = { ...body.Election, election_id: `e${elections.size + 1}`, update_date: '1', voters: new Map<string, any>() };
            elections.set(election.election_id, election);
            return json(200, { election });
        }
        const id = path.split('/')[2];
        const election = elections.get(id);
        if (!election) return json(400, { error: 'Election not found' });
        const isOwner = sub === election.owner_id;
        if (path.endsWith('/vote')) {
            if (election.state !== 'open') return json(400, { error: 'Election is not open' });
            if (election.voters.has(sub)) return json(400, { error: 'User has already voted' });
            election.voters.set(sub, body.ballot);
            return json(200, {});
        }
        if (init.method === 'GET' && path.startsWith('/Election/')) return json(200, { election });
        if (!isOwner) return json(401, { error: 'Does not have permission' });
        if (body && body.expected_update_date !== election.update_date) return json(409, { error: 'stale update_date' });
        if (path.endsWith('/setOpenState')) { election.state = 'closed'; election.update_date = '2'; return json(200, { election }); }
        if (path.endsWith('/setPublicResults')) { election.settings.public_results = true; election.update_date = '3'; return json(200, { election }); }
        if (path.startsWith('/ElectionResult/')) {
            const cands = election.races[0].candidates.map((c: any) => ({
                id: c.candidate_id, name: c.candidate_name, votesPreferredOver: {},
                score: [...election.voters.values()].reduce((sum: number, b: any) =>
                    sum + (b.votes[0].scores.find((s: any) => s.candidate_id === c.candidate_id).score ?? 0), 0),
            })).sort((a: any, b: any) => b.score - a.score);
            return json(200, { results: [{ votingMethod: 'STAR', elected: cands.slice(0, 1), tied: [],
                summaryData: { candidates: cands, nTallyVotes: election.voters.size, nAbstentions: 0 },
                roundResults: [{ winners: cands.slice(0, 1), runner_up: cands.slice(1, 2), logs: [] }] }] });
        }
        return json(404, { error: 'no such route' });
    }) as unknown as typeof fetch;
    const bv = new BvClient({ apiUrl: 'https://bv.test/API', privateKeyPem: privateKey, integrationOnly: true, fetch: fetchImpl });
    return { bv, elections, requests };
}

const setup = () => {
    const fake = fakeBv();
    const errors: string[] = [];
    const deps: Deps = { bv: fake.bv, store: new Store(':memory:'), siteUrl: 'https://bv.test', log: (m) => errors.push(m) };
    return { ...fake, deps, errors };
};

test('create modal: what it refuses', () => {
    const errorsFor = (q: string, o: string) => { const r = parseCreateModal(createValues(q, o)); return r.ok ? {} : r.errors; };
    assert.ok(errorsFor('Hi', 'a\nb').question);
    assert.ok(errorsFor('Lunch?', 'only one').options);
    assert.ok(errorsFor('Lunch?', 'Tacos\ntacos').options);
    assert.ok(errorsFor('Lunch?', Array.from({ length: 21 }, (_, i) => `o${i}`).join('\n')).options);
    assert.deepEqual(parseCreateModal(createValues(' Lunch? ', 'Tacos\n\n  Pizza \n')), { ok: true, question: 'Lunch?', options: ['Tacos', 'Pizza'] });
});

test('vote modal: blanks are null, and nothing outside 0-5 gets through', () => {
    assert.deepEqual(parseVoteModal(voteValues([5, null, 0]), 3), [5, null, 0]);
    assert.deepEqual(parseVoteModal({ score_0: { value: { selected_option: { value: '9' } } } }, 2), [null, null]);
});

test('user text is escaped where Slack treats it as markup', () => {
    assert.equal(esc('<!channel> & <@U1>'), '&lt;!channel&gt; &amp; &lt;@U1&gt;');
});

test('voter ids: stable per user, different across users, workspaces and keys, and never the Slack id', () => {
    const a = fakeBv().bv, b = fakeBv().bv;
    assert.equal(a.voterId('T1', 'U1'), a.voterId('T1', 'U1'));
    assert.notEqual(a.voterId('T1', 'U1'), a.voterId('T1', 'U2'));
    assert.notEqual(a.voterId('T1', 'U1'), a.voterId('T2', 'U1'));
    assert.notEqual(a.voterId('T1', 'U1'), b.voterId('T1', 'U1'));
    assert.ok(!a.voterId('T1', 'U1').includes('U1'));
    assert.notEqual(a.voterId('T1', 'U1'), OWNER_SUB);
});

test('a whole poll: create, two votes, a repeat, a close by the wrong person, a close', async () => {
    const { deps, elections, requests, errors } = setup();
    const { slack, calls, last } = fakeSlack();

    assert.equal(await onCreateSubmit(slack, deps, { team_id: 'T1', user_id: 'U1', channel_id: 'C1', values: createValues('Lunch?', 'Tacos\nPizza\nSalad') }), undefined);
    const [id, election] = [...elections.entries()][0];
    assert.equal(election.owner_id, OWNER_SUB);
    assert.match(election.auth_key, /BEGIN PUBLIC KEY/);
    assert.deepEqual(election.settings.allowed_submit_types, ['submitted_via_integration']);
    assert.equal(election.settings.public_results, false);
    assert.deepEqual(calls.map(c => c.method), ['chat.postMessage', 'chat.update']);
    const buttons = last('chat.update').blocks.at(-1).elements;
    assert.deepEqual(buttons.map((b: any) => [b.action_id, b.value]), [['vote', id], ['close', id]]);

    assert.equal(await onVoteClick(slack, deps, { team_id: 'T1', trigger_id: 't', election_id: id }), undefined);
    assert.equal(last('views.open').view.blocks.length, 4);
    // another workspace can't reach this poll
    assert.match(String(await onVoteClick(slack, deps, { team_id: 'T2', trigger_id: 't', election_id: id })), /can't find/);

    const vote = (user: string, scores: (number | null)[]) => onVoteSubmit(slack, deps, { team_id: 'T1', user_id: user, election_id: id, values: voteValues(scores) });
    assert.equal(await vote('U1', [5, 3, null]), undefined);
    assert.equal(await vote('U2', [0, 5, 1]), undefined);
    assert.match(JSON.stringify(await vote('U1', [0, 0, 5])), /already voted/);
    assert.match(JSON.stringify(await vote('U3', [null, null, null])), /at least one/);
    assert.equal(election.voters.size, 2);
    assert.match(JSON.stringify(last('chat.update').blocks), /2 votes/);
    // BetterVoting saw hashed voter ids, not Slack ids
    for (const voter of election.voters.keys()) assert.match(voter, /^slack-[0-9a-f]{32}$/);
    assert.deepEqual([...election.voters.values()][0].votes[0].scores.map((s: any) => s.score), [5, 3, null]);

    assert.match(String(await onCloseClick(slack, deps, { team_id: 'T1', user_id: 'U2', election_id: id })), /Only <@U1>/);
    assert.equal(election.state, 'open');
    assert.equal(await onCloseClick(slack, deps, { team_id: 'T1', user_id: 'U1', election_id: id }), undefined);
    assert.equal(election.state, 'closed');
    assert.equal(election.settings.public_results, true);
    const closed = JSON.stringify(last('chat.update'));
    assert.match(closed, /Pizza\* wins/);
    assert.match(closed, /https:\/\/bv\.test\/e1\/results/);
    assert.ok(!JSON.stringify(last('chat.update').blocks).includes('"actions"'), 'no buttons on a closed poll');

    assert.match(JSON.stringify(await vote('U4', [5, 5, 5])), /closed/);
    assert.match(String(await onCloseClick(slack, deps, { team_id: 'T1', user_id: 'U1', election_id: id })), /already closed/);
    // owner-only calls were signed as the owner, votes as voters
    assert.ok(requests.filter(r => /setOpenState|setPublicResults|ElectionResult/.test(r.path)).every(r => r.sub === OWNER_SUB));
    assert.ok(requests.filter(r => r.path.endsWith('/vote')).every(r => r.sub !== OWNER_SUB));
    assert.deepEqual(errors, []);
});

test("a channel the bot can't post in: no election is created, and the modal says why", async () => {
    const { deps, elections } = setup();
    const { slack } = fakeSlack({ postError: 'channel_not_found' });
    const answer = await onCreateSubmit(slack, deps, { team_id: 'T1', user_id: 'U1', channel_id: 'D1', values: createValues('Lunch?', 'a\nb') });
    assert.match(JSON.stringify(answer), /invite me/);
    assert.equal(elections.size, 0);
});

test('BetterVoting refusing the poll removes the placeholder message', async () => {
    const { privateKey } = newKey();
    const bv = new BvClient({ apiUrl: 'https://bv.test/API', privateKeyPem: privateKey, integrationOnly: false,
        fetch: (async () => new Response('{"error":"nope"}', { status: 400 })) as unknown as typeof fetch });
    const { slack, calls } = fakeSlack();
    const answer = await onCreateSubmit(slack, { bv, store: new Store(':memory:'), siteUrl: '', log: () => {} },
        { team_id: 'T1', user_id: 'U1', channel_id: 'C1', values: createValues('Lunch?', 'a\nb') });
    assert.match(JSON.stringify(answer), /didn't accept/);
    assert.deepEqual(calls.map(c => c.method), ['chat.postMessage', 'chat.delete']);
});

test('messages fit Slack limits for the largest poll', () => {
    const options = Array.from({ length: 20 }, (_, i) => `${i}`.padEnd(100, 'x'));
    const poll = { election_id: 'e', team_id: 'T', channel_id: 'C', message_ts: '1', creator_user_id: 'U', question: 'q'.repeat(200),
        options, race_id: 'r', candidate_ids: options.map((_, i) => `c-${i}`), state: 'open' as const, vote_count: 0 };
    const modal = voteModal(poll);
    assert.ok(modal.blocks.length <= 100);
    const closed = closedPollMessage(poll, { votingMethod: 'STAR', elected: [{ id: 'c-0', name: options[0], score: 5 }], tied: [],
        summaryData: { candidates: options.map((name, i) => ({ id: `c-${i}`, name, score: 5 })), nTallyVotes: 1, nAbstentions: 0 }, roundResults: [] }, 'https://x');
    assert.ok(closed.blocks[0].text!.text.length <= 3000, `section text is ${closed.blocks[0].text!.text.length} chars; Slack allows 3000`);
});
