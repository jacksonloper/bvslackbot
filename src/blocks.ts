// Everything the bot shows in Slack: the two modals and the poll message.

import type { BvRaceResult } from './bv.ts';
import type { Poll } from './store.ts';

export const MAX_OPTIONS = 20;      // one input per option in the vote modal; Slack allows 100 blocks
export const MAX_OPTION_LENGTH = 100;
export const MAX_QUESTION_LENGTH = 200;

/** User text goes into mrkdwn fields, where these three characters are control characters. */
export const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const plain = (text: string) => ({ type: 'plain_text' as const, text, emoji: true });

export function createModal(channelId: string, initialQuestion: string) {
    return {
        type: 'modal' as const,
        callback_id: 'create_poll',
        private_metadata: channelId,
        title: plain('New STAR poll'),
        submit: plain('Post poll'),
        close: plain('Cancel'),
        blocks: [
            {
                type: 'input', block_id: 'question', label: plain('Question'),
                element: {
                    type: 'plain_text_input', action_id: 'value', max_length: MAX_QUESTION_LENGTH,
                    ...(initialQuestion ? { initial_value: initialQuestion.slice(0, MAX_QUESTION_LENGTH) } : {}),
                },
            },
            {
                type: 'input', block_id: 'options', label: plain('Options'),
                hint: plain(`One per line, 2 to ${MAX_OPTIONS}.`),
                element: { type: 'plain_text_input', action_id: 'value', multiline: true },
            },
            {
                type: 'context',
                elements: [{ type: 'mrkdwn', text: 'Everyone scores each option from 0 to 5. The two highest-scoring options go to a runoff, and the one preferred on more ballots wins. Votes are counted by BetterVoting. Scores stay hidden until the poll is closed.' }],
            },
        ],
    };
}

/** Reads the create modal. Returns either the poll or the errors to show under each field. */
export function parseCreateModal(values: any):
    { ok: true; question: string; options: string[] } | { ok: false; errors: Record<string, string> } {
    const question = String(values?.question?.value?.value ?? '').trim();
    const options = String(values?.options?.value?.value ?? '').split('\n').map(s => s.trim()).filter(Boolean);
    const errors: Record<string, string> = {};
    if (question.length < 3) errors.question = 'The question needs at least 3 characters.';
    if (options.length < 2) errors.options = 'Give at least 2 options, one per line.';
    else if (options.length > MAX_OPTIONS) errors.options = `That's ${options.length} options; the most a poll can have is ${MAX_OPTIONS}.`;
    else if (options.some(o => o.length > MAX_OPTION_LENGTH)) errors.options = `Each option can be at most ${MAX_OPTION_LENGTH} characters.`;
    else if (new Set(options.map(o => o.toLowerCase())).size !== options.length) errors.options = 'Two of the options are the same.';
    return Object.keys(errors).length ? { ok: false, errors } : { ok: true, question, options };
}

const SCORE_LABELS = ['0 (worst)', '1', '2', '3', '4', '5 (best)'];

export function voteModal(poll: Poll) {
    return {
        type: 'modal' as const,
        callback_id: 'cast_vote',
        private_metadata: poll.election_id,
        title: plain('Vote'),
        submit: plain('Cast vote'),
        close: plain('Cancel'),
        blocks: [
            { type: 'section', text: { type: 'mrkdwn', text: `*${esc(poll.question)}*\nScore each option from 0 to 5. You can give the same score to more than one. An option you leave blank counts as 0. Your vote can't be changed after you cast it.` } },
            ...poll.options.map((option, i) => ({
                type: 'input', block_id: `score_${i}`, optional: true, label: plain(option),
                element: {
                    type: 'static_select', action_id: 'value', placeholder: plain('No score'),
                    options: SCORE_LABELS.map((label, score) => ({ text: plain(label), value: String(score) })),
                },
            })),
        ],
    };
}

/** One score per option, in order; null where the voter left it blank. */
export function parseVoteModal(values: any, nOptions: number): (number | null)[] {
    return Array.from({ length: nOptions }, (_, i) => {
        const v = values?.[`score_${i}`]?.value?.selected_option?.value;
        const n = v === undefined || v === null ? NaN : Number(v);
        return Number.isInteger(n) && n >= 0 && n <= 5 ? n : null;
    });
}

const votes = (n: number) => `${n} vote${n === 1 ? '' : 's'}`;

export function openPollMessage(poll: Pick<Poll, 'question' | 'options' | 'creator_user_id' | 'vote_count'>, electionId: string | null) {
    const text = `STAR poll: ${poll.question}`;
    const blocks: any[] = [
        { type: 'section', text: { type: 'mrkdwn', text: `*${esc(poll.question)}*\n${poll.options.map(o => `• ${esc(o)}`).join('\n')}` } },
        { type: 'context', elements: [{ type: 'mrkdwn', text: `STAR Voting poll by <@${poll.creator_user_id}> · ${electionId ? votes(poll.vote_count) : 'setting up…'}` }] },
    ];
    if (electionId) {
        blocks.push({
            type: 'actions',
            elements: [
                { type: 'button', action_id: 'vote', style: 'primary', text: plain('Vote'), value: electionId },
                {
                    type: 'button', action_id: 'close', text: plain('Close poll'), value: electionId,
                    confirm: {
                        title: plain('Close this poll?'),
                        text: plain('Voting ends and the results are posted here. Only the person who started the poll can close it.'),
                        confirm: plain('Close poll'), deny: plain('Keep open'),
                    },
                },
            ],
        });
    }
    return { text, blocks };
}

export function closedPollMessage(poll: Poll, result: BvRaceResult, resultsUrl: string) {
    const n = result.summaryData.nTallyVotes;
    const lines: string[] = [];
    if (n === 0 || result.elected.length === 0) {
        lines.push('_Closed with no votes._');
    } else {
        lines.push(`:trophy: *${esc(result.elected[0].name)}* wins.`);
        const round = result.roundResults[0];
        const winner = round?.winners[0] as any;
        const runnerUp = round?.runner_up[0] as any;
        if (winner?.votesPreferredOver && runnerUp) {
            const forWinner = winner.votesPreferredOver[runnerUp.id] ?? 0;
            const forRunnerUp = runnerUp.votesPreferredOver?.[winner.id] ?? 0;
            lines.push(`Runoff: ${forWinner} preferred ${esc(winner.name)}, ${forRunnerUp} preferred ${esc(runnerUp.name)}, ${n - forWinner - forRunnerUp} had no preference.`);
        }
        const byScore = [...result.summaryData.candidates].sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
        lines.push('', 'Total scores:', ...byScore.map(c => `• ${esc(c.name)}: ${c.score ?? 0} (average ${((c.score ?? 0) / n).toFixed(1)})`));
    }
    const text = `STAR poll closed: ${poll.question}`;
    const blocks = [
        { type: 'section', text: { type: 'mrkdwn', text: `*${esc(poll.question)}*\n${lines.join('\n')}` } },
        { type: 'context', elements: [{ type: 'mrkdwn', text: `STAR Voting poll by <@${poll.creator_user_id}> · closed · ${votes(n)} · <${resultsUrl}|Full results on BetterVoting>` }] },
    ];
    return { text, blocks };
}
