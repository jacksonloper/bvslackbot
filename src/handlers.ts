// What happens on each Slack interaction. These take a Slack client and plain arguments
// rather than Bolt's objects, so the tests can run them with a fake Slack.

import { AlreadyVotedError, BvClient, BvError } from './bv.ts';
import { closedPollMessage, createModal, openPollMessage, parseCreateModal, parseVoteModal, voteModal } from './blocks.ts';
import type { Store } from './store.ts';

/** The handful of Slack Web API methods the bot calls. */
export interface SlackClient {
    views: { open(args: { trigger_id: string; view: any }): Promise<unknown> };
    chat: {
        postMessage(args: { channel: string; text: string; blocks?: any[] }): Promise<{ ts?: string; channel?: string }>;
        update(args: { channel: string; ts: string; text: string; blocks?: any[] }): Promise<unknown>;
        delete(args: { channel: string; ts: string }): Promise<unknown>;
    };
}

export interface Deps {
    bv: BvClient;
    store: Store;
    /** e.g. https://bettervoting.com */
    siteUrl: string;
    log: (msg: string, err?: unknown) => void;
}

/** What a modal submission answers Slack with: nothing (close the modal) or errors under fields. */
export type ViewAck = void | { response_action: 'errors'; errors: Record<string, string> };

const slackErrorCode = (err: unknown): string => (err as any)?.data?.error ?? '';

/** `/starpoll [question]` */
export async function onCommand(slack: SlackClient, args: { trigger_id: string; channel_id: string; text: string }): Promise<void> {
    await slack.views.open({ trigger_id: args.trigger_id, view: createModal(args.channel_id, args.text.trim()) });
}

/** The create modal was submitted. Slack wants an answer within 3 seconds. */
export async function onCreateSubmit(slack: SlackClient, deps: Deps,
    args: { team_id: string; user_id: string; channel_id: string; values: any }): Promise<ViewAck> {
    const parsed = parseCreateModal(args.values);
    if (!parsed.ok) return { response_action: 'errors', errors: parsed.errors };
    const draft = { question: parsed.question, options: parsed.options, creator_user_id: args.user_id, vote_count: 0 };

    // Post first: it's the step most likely to fail (the bot may not be allowed in the
    // channel), and failing here leaves no orphan election behind.
    let posted: { ts?: string; channel?: string };
    try {
        posted = await slack.chat.postMessage({ channel: args.channel_id, ...openPollMessage(draft, null) });
    } catch (err) {
        const code = slackErrorCode(err);
        deps.log(`couldn't post poll in ${args.channel_id}: ${code}`, err);
        const why = ['not_in_channel', 'channel_not_found', 'no_permission'].includes(code)
            ? "I can't post in that conversation. In a private channel, invite me first with /invite; polls in direct messages aren't supported."
            : "Slack wouldn't let me post the poll. Try again in a moment.";
        return { response_action: 'errors', errors: { question: why } };
    }
    const channel = posted.channel ?? args.channel_id;
    const ts = posted.ts!;

    try {
        const election = await deps.bv.createPoll(parsed);
        const race = election.races[0];
        deps.store.savePoll({
            election_id: election.election_id, team_id: args.team_id, channel_id: channel, message_ts: ts,
            creator_user_id: args.user_id, question: parsed.question, options: parsed.options,
            race_id: race.race_id, candidate_ids: race.candidates.map(c => c.candidate_id), state: 'open', vote_count: 0,
        });
        await slack.chat.update({ channel, ts, ...openPollMessage(draft, election.election_id) });
    } catch (err) {
        deps.log('creating the poll failed', err);
        await slack.chat.delete({ channel, ts }).catch(e => deps.log('could not remove the placeholder message', e));
        return { response_action: 'errors', errors: { question: "BetterVoting didn't accept the poll. Try again in a moment." } };
    }
}

/** The Vote button. Returns a message to show only to the person who clicked, if there is one. */
export async function onVoteClick(slack: SlackClient, deps: Deps,
    args: { team_id: string; trigger_id: string; election_id: string }): Promise<string | void> {
    const poll = deps.store.getPoll(args.team_id, args.election_id);
    if (!poll) return "I can't find that poll any more.";
    if (poll.state !== 'open') return 'That poll is closed.';
    await slack.views.open({ trigger_id: args.trigger_id, view: voteModal(poll) });
}

/** The vote modal was submitted. */
export async function onVoteSubmit(slack: SlackClient, deps: Deps,
    args: { team_id: string; user_id: string; election_id: string; values: any }): Promise<ViewAck> {
    const fail = (message: string): ViewAck => ({ response_action: 'errors', errors: { score_0: message } });
    const poll = deps.store.getPoll(args.team_id, args.election_id);
    if (!poll) return fail("I can't find that poll any more.");
    if (poll.state !== 'open') return fail('That poll is closed.');

    const scores = parseVoteModal(args.values, poll.options.length);
    if (scores.every(s => s === null)) return fail('Score at least one option before casting your vote.');
    try {
        await deps.bv.castVote(
            { election_id: poll.election_id, races: [{ race_id: poll.race_id, candidates: poll.candidate_ids.map((id, i) => ({ candidate_id: id, candidate_name: poll.options[i] })) }] },
            deps.bv.voterId(args.team_id, args.user_id),
            scores,
        );
    } catch (err) {
        if (err instanceof AlreadyVotedError) return fail("You've already voted in this poll.");
        if (err instanceof BvError && /not open/i.test(err.message)) return fail('That poll is closed.');
        deps.log('casting a vote failed', err);
        return fail("BetterVoting didn't accept the vote. Try again in a moment.");
    }
    // The vote is in. A failure to refresh the count on the message mustn't look like a failed vote.
    const vote_count = deps.store.countVote(poll.election_id);
    await slack.chat.update({ channel: poll.channel_id, ts: poll.message_ts, ...openPollMessage({ ...poll, vote_count }, poll.election_id) })
        .catch(e => deps.log('could not refresh the vote count', e));
}

/** The Close poll button. Returns a message to show only to the person who clicked, if there is one. */
export async function onCloseClick(slack: SlackClient, deps: Deps,
    args: { team_id: string; user_id: string; election_id: string }): Promise<string | void> {
    const poll = deps.store.getPoll(args.team_id, args.election_id);
    if (!poll) return "I can't find that poll any more.";
    if (poll.state !== 'open') return 'That poll is already closed.';
    if (poll.creator_user_id !== args.user_id) return `Only <@${poll.creator_user_id}>, who started this poll, can close it.`;
    let result;
    try {
        result = await deps.bv.closePoll(poll.election_id);
    } catch (err) {
        deps.log('closing the poll failed', err);
        return "BetterVoting didn't close the poll. Try again in a moment.";
    }
    deps.store.markClosed(poll.election_id);
    const resultsUrl = `${deps.siteUrl}/${poll.election_id}/results`;
    await slack.chat.update({ channel: poll.channel_id, ts: poll.message_ts, ...closedPollMessage(poll, result, resultsUrl) });
}
