// Makes the RSA key that owns every poll this deployment creates. Run once.
// Lose it and the bot can no longer close its open polls; leak it and someone else can.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const file = process.argv[2] ?? 'secrets/bv-private.pem';
if (fs.existsSync(file)) {
    console.error(`${file} already exists; not overwriting it.`);
    process.exit(1);
}
const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
fs.writeFileSync(file, privateKey, { mode: 0o600 });
console.log(`Wrote ${file}. Keep it out of git and back it up somewhere safe.`);
