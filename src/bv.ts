// Client for the BetterVoting API, for an integration that holds an election auth_key.
//
// How the bot proves who it is: every election it creates carries the bot's RSA public
// key as `auth_key`. A request to that election with a `custom_id_token` cookie signed by
// the matching private key is trusted, and the token's `sub` says who is acting:
//   - sub === the election's owner_id  -> the bot itself, with owner rights
//   - any other sub                    -> a voter, whose voter id is that sub
// The same key signs both kinds of token, so a token must never leave this process.
// See docs/contributions/developers/7_auth_key.md in Equal-Vote/bettervoting.

import crypto from 'node:crypto';

export const OWNER_SUB = 'bvslackbot';
const TOKEN_LIFETIME_SECONDS = 60;

export interface PollSpec {
    question: string;
    options: string[];
}

export interface BvElection {
    election_id: string;
    state: string;
    update_date: string;
    races: { race_id: string; candidates: { candidate_id: string; candidate_name: string }[] }[];
}

export interface BvCandidateResult {
    id: string;
    name: string;
    score?: number;
}

export interface BvRaceResult {
    votingMethod: string;
    elected: BvCandidateResult[];
    tied: BvCandidateResult[];
    summaryData: { candidates: BvCandidateResult[]; nTallyVotes: number; nAbstentions: number };
    roundResults: { winners: BvCandidateResult[]; runner_up: BvCandidateResult[]; logs: unknown[] }[];
}

export class BvError extends Error {
    status: number;
    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

export class AlreadyVotedError extends BvError {}

export interface BvClientOptions {
    apiUrl: string; // e.g. https://bettervoting.com/API
    privateKeyPem: string;
    /** Ask BetterVoting to refuse votes from its website (needs allowed_submit_types support). */
    integrationOnly: boolean;
    fetch?: typeof fetch;
}

export class BvClient {
    private apiUrl: string;
    private privateKey: crypto.KeyObject;
    private publicKeyPem: string;
    private voterIdKey: Buffer;
    private integrationOnly: boolean;
    private fetch: typeof fetch;

    constructor(opts: BvClientOptions) {
        this.apiUrl = opts.apiUrl.replace(/\/+$/, '');
        this.privateKey = crypto.createPrivateKey(opts.privateKeyPem);
        if (this.privateKey.asymmetricKeyType !== 'rsa') {
            throw new Error('BetterVoting only accepts RS256, so the private key must be RSA');
        }
        this.publicKeyPem = crypto.createPublicKey(this.privateKey).export({ type: 'spki', format: 'pem' }).toString();
        // Voter ids are a keyed hash, so BetterVoting never learns Slack user ids, and nobody
        // without the private key can work out which voter id belongs to which Slack user.
        this.voterIdKey = crypto.createHash('sha256')
            .update('bvslackbot voter ids\n')
            .update(this.privateKey.export({ type: 'pkcs8', format: 'der' }))
            .digest();
        this.integrationOnly = opts.integrationOnly;
        this.fetch = opts.fetch ?? fetch;
    }

    /** The voter id BetterVoting sees for a Slack user. Stable across polls in a workspace. */
    voterId(teamId: string, userId: string): string {
        const mac = crypto.createHmac('sha256', this.voterIdKey).update(`${teamId}:${userId}`).digest('hex');
        return `slack-${mac.slice(0, 32)}`;
    }

    signToken(sub: string): string {
        const now = Math.floor(Date.now() / 1000);
        const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
        const body = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({ sub, iat: now, exp: now + TOKEN_LIFETIME_SECONDS })}`;
        const sig = crypto.sign('RSA-SHA256', Buffer.from(body), this.privateKey).toString('base64url');
        return `${body}.${sig}`;
    }

    private async request<T>(method: string, path: string, sub: string | null, body?: unknown): Promise<T> {
        const headers: Record<string, string> = {};
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        if (sub !== null) headers['Cookie'] = `custom_id_token=${this.signToken(sub)}`;
        const res = await this.fetch(`${this.apiUrl}${path}`, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        let json: any = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        if (!res.ok) {
            const message = json?.error ?? json?.message ?? text.slice(0, 200) ?? res.statusText;
            throw new BvError(res.status, String(message));
        }
        return json as T;
    }

    async createPoll(spec: PollSpec): Promise<BvElection> {
        const settings: Record<string, unknown> = {
            voter_access: 'open',
            // one ballot per voter id; for a signed vote the voter id is the token's sub
            voter_authentication: { voter_id: true },
            // Nobody sees a tally while the poll is open, the bot included. closePoll() turns this on.
            public_results: false,
        };
        if (this.integrationOnly) settings.allowed_submit_types = ['submitted_via_integration'];
        const { election } = await this.request<{ election: BvElection }>('POST', '/Elections', OWNER_SUB, {
            Election: {
                title: spec.question,
                owner_id: OWNER_SUB,
                state: 'open',
                is_public: false,
                auth_key: this.publicKeyPem,
                races: [{
                    race_id: `r-${crypto.randomBytes(4).toString('hex')}`,
                    title: spec.question,
                    voting_method: 'STAR',
                    num_winners: 1,
                    candidates: spec.options.map((name, i) => ({ candidate_id: `c-${i}`, candidate_name: name })),
                }],
                settings,
            },
        });
        return election;
    }

    /** Scores are 0-5, or null for a candidate the voter left blank; one per candidate, in order. */
    async castVote(election: Pick<BvElection, 'election_id' | 'races'>, voterId: string, scores: (number | null)[]): Promise<void> {
        const race = election.races[0];
        try {
            await this.request('POST', `/Election/${election.election_id}/vote`, voterId, {
                ballot: {
                    election_id: election.election_id,
                    status: 'submitted',
                    date_submitted: Date.now(),
                    votes: [{
                        race_id: race.race_id,
                        scores: race.candidates.map((c, i) => ({ candidate_id: c.candidate_id, score: scores[i] ?? null })),
                    }],
                },
            });
        } catch (err) {
            if (err instanceof BvError && err.status === 400 && /already voted/i.test(err.message)) {
                throw new AlreadyVotedError(err.status, err.message);
            }
            throw err;
        }
    }

    async getElection(electionId: string): Promise<BvElection> {
        const { election } = await this.request<{ election: BvElection }>('GET', `/Election/${electionId}`, OWNER_SUB);
        return election;
    }

    /** Closes the poll, makes its results public on the website, and returns them. */
    async closePoll(electionId: string): Promise<BvRaceResult> {
        // Each change must quote the election's current update_date (optimistic concurrency).
        let election = await this.getElection(electionId);
        if (election.state === 'open') {
            ({ election } = await this.request<{ election: BvElection }>('POST', `/Election/${electionId}/setOpenState`, OWNER_SUB, {
                open: false,
                expected_update_date: election.update_date,
            }));
        }
        await this.request('POST', `/Election/${electionId}/setPublicResults`, OWNER_SUB, {
            public_results: true,
            expected_update_date: election.update_date,
        });
        const { results } = await this.request<{ results: BvRaceResult[] }>('GET', `/ElectionResult/${electionId}`, OWNER_SUB);
        return results[0];
    }

    async deletePoll(electionId: string): Promise<void> {
        await this.request('DELETE', `/Election/${electionId}`, OWNER_SUB);
    }
}
