// Wires the handlers to Slack through Bolt.

import { App, type Installation, type InstallationQuery } from '@slack/bolt';
import { BvClient } from './bv.ts';
import { BOT_SCOPES, loadConfig } from './config.ts';
import { onCloseClick, onCommand, onCreateSubmit, onVoteClick, onVoteSubmit, type Deps } from './handlers.ts';
import { Store } from './store.ts';

const config = loadConfig();
const store = new Store(config.dbPath);
const deps: Deps = {
    store,
    siteUrl: config.siteUrl,
    bv: new BvClient({ apiUrl: config.apiUrl, privateKeyPem: config.privateKeyPem, integrationOnly: config.integrationOnly }),
    // Errors only, and never a token or a ballot.
    log: (msg, err) => console.error(msg, err instanceof Error ? err.message : err ?? ''),
};

const installationId = (i: { isEnterpriseInstall?: boolean; enterpriseId?: string; teamId?: string }) =>
    i.isEnterpriseInstall && i.enterpriseId ? i.enterpriseId : i.teamId;

const app = config.mode === 'socket'
    ? new App({ socketMode: true, appToken: config.appToken, token: config.botToken })
    : new App({
        signingSecret: config.signingSecret,
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        stateSecret: config.stateSecret,
        scopes: BOT_SCOPES,
        installationStore: {
            storeInstallation: async (installation: Installation) => {
                const id = installationId({ isEnterpriseInstall: installation.isEnterpriseInstall, enterpriseId: installation.enterprise?.id, teamId: installation.team?.id });
                if (!id) throw new Error('installation has no team or enterprise id');
                store.saveInstallation(id, installation);
            },
            fetchInstallation: async (query: InstallationQuery<boolean>) => {
                const id = installationId(query);
                const found = id ? store.getInstallation<Installation>(id) : undefined;
                if (!found) throw new Error('this workspace has not installed the app');
                return found;
            },
            deleteInstallation: async (query: InstallationQuery<boolean>) => {
                const id = installationId(query);
                if (id) store.deleteInstallation(id);
            },
        },
    });

app.command('/starpoll', async ({ ack, command, client, respond }) => {
    await ack();
    try {
        await onCommand(client, { trigger_id: command.trigger_id, channel_id: command.channel_id, text: command.text ?? '' });
    } catch (err) {
        deps.log('opening the create modal failed', err);
        await respond({ response_type: 'ephemeral', text: "Sorry, I couldn't open the poll form. Try again." });
    }
});

app.view('create_poll', async ({ ack, body, view, client }) => {
    const answer = await onCreateSubmit(client, deps, {
        team_id: body.team?.id ?? body.user.team_id ?? '', user_id: body.user.id,
        channel_id: view.private_metadata, values: view.state.values,
    });
    await (answer ? ack(answer) : ack());
});

app.action('vote', async ({ ack, body, client, respond }) => {
    await ack();
    if (body.type !== 'block_actions') return;
    const action = body.actions[0];
    const message = await onVoteClick(client, deps, {
        team_id: body.team?.id ?? '', trigger_id: body.trigger_id, election_id: 'value' in action ? action.value ?? '' : '',
    });
    if (message) await respond({ response_type: 'ephemeral', replace_original: false, text: message });
});

app.view('cast_vote', async ({ ack, body, view, client }) => {
    const answer = await onVoteSubmit(client, deps, {
        team_id: body.team?.id ?? body.user.team_id ?? '', user_id: body.user.id,
        election_id: view.private_metadata, values: view.state.values,
    });
    await (answer ? ack(answer) : ack());
});

app.action('close', async ({ ack, body, client, respond }) => {
    await ack();
    if (body.type !== 'block_actions') return;
    const action = body.actions[0];
    const message = await onCloseClick(client, deps, {
        team_id: body.team?.id ?? '', user_id: body.user.id, election_id: 'value' in action ? action.value ?? '' : '',
    });
    if (message) await respond({ response_type: 'ephemeral', replace_original: false, text: message });
});

await app.start(config.port);
console.log(config.mode === 'socket'
    ? 'bvslackbot running in Socket Mode'
    : `bvslackbot listening on :${config.port} (install at /slack/install)`);
