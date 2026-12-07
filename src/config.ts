// Settings, all from the environment. See .env.example.

import fs from 'node:fs';

const env = (name: string): string | undefined => process.env[name]?.trim() || undefined;
const need = (name: string): string => {
    const v = env(name);
    if (!v) throw new Error(`${name} is not set. See .env.example.`);
    return v;
};

export function loadConfig() {
    // The private key that owns every poll this deployment creates. There is deliberately
    // no default: `npm run keygen` makes one, and it must never be committed.
    const keyFile = env('BV_PRIVATE_KEY_FILE') ?? 'secrets/bv-private.pem';
    const privateKeyPem = env('BV_PRIVATE_KEY') ?? (fs.existsSync(keyFile) ? fs.readFileSync(keyFile, 'utf8') : undefined);
    if (!privateKeyPem) throw new Error(`No BetterVoting key: run "npm run keygen", or set BV_PRIVATE_KEY or BV_PRIVATE_KEY_FILE.`);

    const siteUrl = (env('BV_SITE_URL') ?? 'https://bettervoting.com').replace(/\/+$/, '');
    const common = {
        privateKeyPem,
        siteUrl,
        apiUrl: env('BV_API_URL') ?? `${siteUrl}/API`,
        integrationOnly: env('BV_INTEGRATION_ONLY') === 'true',
        dbPath: env('DB_PATH') ?? 'bvslackbot.sqlite',
        port: Number(env('PORT') ?? 3000),
    };

    // Socket Mode: one workspace, no public URL. For development.
    if (env('SLACK_APP_TOKEN')) {
        return { ...common, mode: 'socket' as const, appToken: need('SLACK_APP_TOKEN'), botToken: need('SLACK_BOT_TOKEN') };
    }
    // HTTP: any number of workspaces install through OAuth. Needs a public HTTPS URL.
    return {
        ...common, mode: 'http' as const,
        signingSecret: need('SLACK_SIGNING_SECRET'),
        clientId: need('SLACK_CLIENT_ID'),
        clientSecret: need('SLACK_CLIENT_SECRET'),
        stateSecret: need('SLACK_STATE_SECRET'),
    };
}

export const BOT_SCOPES = ['commands', 'chat:write', 'chat:write.public'];
