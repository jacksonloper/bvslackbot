# bvslackbot

A Slack app for STAR Voting polls. Someone types `/starpoll`, the poll appears in the
channel, people score each option from 0 to 5 in a pop-up, and whoever started the poll
closes it to post the winner. [BetterVoting](https://bettervoting.com) holds the ballots
and does the counting.

**Status: first draft.** The poll logic is tested against a real BetterVoting backend
with a pretend Slack. It has not yet been run against a real Slack workspace.

## How it works

```
Slack  ──signed request──▶  bvslackbot  ──signed token──▶  BetterVoting
(who clicked what)          (this repo)                    (elections, ballots, tally)
```

- Each poll is a BetterVoting election created with the bot's RSA public key as its
  `auth_key`. Requests signed by the matching private key are trusted for that election.
- The bot closes polls with a token that names itself, and casts each vote with a token
  that names the voter. The voter name is a keyed hash of the Slack workspace and user id,
  so BetterVoting never sees Slack ids and enforces one vote per person.
- Scores are hidden while a poll is open, from everyone including the bot. Closing the
  poll publishes the results on BetterVoting and posts a summary in Slack.

| Slack event | What the bot does |
|---|---|
| `/starpoll [question]` | Opens a form: question, and options one per line (2 to 20) |
| Form submitted | Posts the poll message, creates the election |
| **Vote** button | Opens a form with a 0–5 picker per option |
| Vote submitted | Casts the ballot; shows "already voted" if it's a repeat |
| **Close poll** button | Poll starter only: closes, tallies, replaces the message with results |

## What it stores

One SQLite file (`DB_PATH`) with two tables: the bot token for each workspace that
installed the app, and one row per poll (election id, channel, message, who started it,
question, options, vote count). No ballots and no record of who voted.

The file holds Slack bot tokens, so treat it as a secret. The other secret is the private
key (`secrets/bv-private.pem`). Whoever has it can close every poll this deployment made
and cast votes in the open ones, so it is never committed and there is no default.

## Try it in one workspace (no public URL needed)

Needs Node 22.18 or newer. It runs the TypeScript directly; there is no build step.

1. `npm install`, then `npm run keygen`.
2. At <https://api.slack.com/apps> choose **Create New App → From a manifest**, pick a
   workspace, and paste [manifest.dev.yml](manifest.dev.yml).
3. Under **Basic Information → App-Level Tokens**, make a token with the
   `connections:write` scope. Under **Install App**, install it and copy the bot token.
4. `cp .env.example .env` and fill in `SLACK_APP_TOKEN` and `SLACK_BOT_TOKEN`.
5. `npm start`, then type `/starpoll` in any public channel.

This is Socket Mode: the bot opens a connection out to Slack, so it works from a laptop
but only while the laptop is running.

## Hosting it for many workspaces

Run it somewhere with a public HTTPS address, with the `SLACK_SIGNING_SECRET`,
`SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` and `SLACK_STATE_SECRET` settings instead of the
two tokens. Create the Slack app from [manifest.yml](manifest.yml) with your host filled
in. Workspaces install it at `https://YOUR-HOST/slack/install`. This path boots and
checks request signatures, but no real install has been done through it yet.

## Settings

See [.env.example](.env.example). The one worth knowing about:

- `BV_INTEGRATION_ONLY=true` makes each poll refuse votes from the BetterVoting website,
  so the only way to vote is through Slack. It needs
  [Equal-Vote/bettervoting#1821](https://github.com/Equal-Vote/bettervoting/pull/1821).
  Without it, someone who learns a poll's election id could vote on the website, as many
  times as they like. The bot doesn't show the id until the poll closes.

## Tests

- `npm test`: the handlers against a pretend Slack and a pretend BetterVoting.
- `BV_API_URL=http://localhost:5001/API npm run test:local-stack`: a whole poll against a
  real BetterVoting backend. It refuses to run against bettervoting.com.
- `npm run typecheck`

## Known gaps

- Not yet run against real Slack.
- Creating a poll makes three network calls before answering Slack, which allows 3
  seconds. If BetterVoting is slow the form will show a timeout even though the poll
  may have been posted.
- Polls don't close on a timer, and there is no way to list or delete them.
- Private channels need the bot invited first. Direct messages aren't supported.
- One vote each, and it can't be changed.
- The vote count on the message is the bot's own tally of accepted votes.
- No key rotation procedure yet. Changing the key orphans open polls and changes every
  voter's hashed id.
- STAR with a single winner only.
