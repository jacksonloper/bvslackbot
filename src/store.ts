// What the bot remembers, in one SQLite file:
//   - installations: one row per Slack workspace that installed the app (its bot token)
//   - polls: one row per poll, tying a BetterVoting election to a Slack message
// It holds no ballots and no record of who voted; BetterVoting has those.

import { DatabaseSync } from 'node:sqlite';

export interface Poll {
    election_id: string;
    team_id: string;
    channel_id: string;
    message_ts: string;
    creator_user_id: string;
    question: string;
    options: string[];
    race_id: string;
    candidate_ids: string[];
    state: 'open' | 'closed';
    vote_count: number;
}

type PollRow = Omit<Poll, 'options' | 'candidate_ids'> & { options: string; candidate_ids: string };

export class Store {
    private db: DatabaseSync;

    constructor(path: string) {
        this.db = new DatabaseSync(path);
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS installations (
                id TEXT PRIMARY KEY,           -- team id, or enterprise id for org-wide installs
                data TEXT NOT NULL,            -- the installation as Bolt gave it to us (JSON, includes the bot token)
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS polls (
                election_id TEXT PRIMARY KEY,
                team_id TEXT NOT NULL,
                channel_id TEXT NOT NULL,
                message_ts TEXT NOT NULL,
                creator_user_id TEXT NOT NULL,
                question TEXT NOT NULL,
                options TEXT NOT NULL,
                race_id TEXT NOT NULL,
                candidate_ids TEXT NOT NULL,
                state TEXT NOT NULL DEFAULT 'open',
                vote_count INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );
        `);
    }

    saveInstallation(id: string, data: unknown): void {
        this.db.prepare(`INSERT INTO installations (id, data, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`)
            .run(id, JSON.stringify(data), new Date().toISOString());
    }

    getInstallation<T>(id: string): T | undefined {
        const row = this.db.prepare('SELECT data FROM installations WHERE id = ?').get(id) as { data: string } | undefined;
        return row ? JSON.parse(row.data) as T : undefined;
    }

    deleteInstallation(id: string): void {
        this.db.prepare('DELETE FROM installations WHERE id = ?').run(id);
    }

    savePoll(poll: Poll): void {
        this.db.prepare(`INSERT INTO polls
            (election_id, team_id, channel_id, message_ts, creator_user_id, question, options, race_id, candidate_ids, state, vote_count, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(poll.election_id, poll.team_id, poll.channel_id, poll.message_ts, poll.creator_user_id, poll.question,
                JSON.stringify(poll.options), poll.race_id, JSON.stringify(poll.candidate_ids), poll.state, poll.vote_count,
                new Date().toISOString());
    }

    /** Looked up by workspace as well as id, so one workspace can't act on another's poll. */
    getPoll(teamId: string, electionId: string): Poll | undefined {
        const row = this.db.prepare('SELECT * FROM polls WHERE election_id = ? AND team_id = ?').get(electionId, teamId) as PollRow | undefined;
        if (!row) return undefined;
        return { ...row, options: JSON.parse(row.options), candidate_ids: JSON.parse(row.candidate_ids) };
    }

    /** Returns the new count. */
    countVote(electionId: string): number {
        const row = this.db.prepare('UPDATE polls SET vote_count = vote_count + 1 WHERE election_id = ? RETURNING vote_count')
            .get(electionId) as { vote_count: number };
        return row.vote_count;
    }

    markClosed(electionId: string): void {
        this.db.prepare(`UPDATE polls SET state = 'closed' WHERE election_id = ?`).run(electionId);
    }
}
