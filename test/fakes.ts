// A stand-in for Slack that records what the bot did.
import type { SlackClient } from '../src/handlers.ts';

export function fakeSlack(opts: { postError?: string } = {}) {
    const calls: { method: string; args: any }[] = [];
    let ts = 1000;
    const slack: SlackClient = {
        views: { open: async (args) => { calls.push({ method: 'views.open', args }); return {}; } },
        chat: {
            postMessage: async (args) => {
                calls.push({ method: 'chat.postMessage', args });
                if (opts.postError) throw Object.assign(new Error(opts.postError), { data: { error: opts.postError } });
                return { ts: String(++ts), channel: args.channel };
            },
            update: async (args) => { calls.push({ method: 'chat.update', args }); return {}; },
            delete: async (args) => { calls.push({ method: 'chat.delete', args }); return {}; },
        },
    };
    const last = (method: string) => calls.filter(c => c.method === method).at(-1)?.args;
    return { slack, calls, last };
}

/** What Slack sends as view.state.values for the two modals. */
export const createValues = (question: string, options: string) =>
    ({ question: { value: { value: question } }, options: { value: { value: options } } });
export const voteValues = (scores: (number | null)[]) =>
    Object.fromEntries(scores.map((s, i) => [`score_${i}`, { value: { selected_option: s === null ? null : { value: String(s) } } }]));
