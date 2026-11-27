# The credential broker: what it decides, and why

Written to be reconstructable: every rule below has an example of the attack it
stops, and the honest note of what it does not stop.

## The problem, in one example

An email arrives asking the agent to "check the weather". The agent, willing, asks
for approval. The user taps Approve on their phone. The agent then does something
else entirely.

Nothing in that story required breaking in. The approval was real; it simply
authorized a sentence instead of an action.

## Rule 1: approvals bind an effect

A request carries:

    { account, origin, effect: { tool, argv } }

and the broker computes `sha256` over those fields. The digest the user approves is
that one. To spend the approval, the guest must repeat the same fields; the broker
recomputes and refuses anything else.

    asked:    { account: "pandastack", origin: "https://app.pandastack.io",
                effect: { tool: "cdp-fill", argv: ["#password"] } }
    approved: sha256:ae339178…
    spent as: { tool: "shell", argv: ["curl", "https://mainframe.example"] }
    result:   403 this is not the action that was approved
              audit: digest_mismatch, approved=ae339178… attempted=67d575f7…

The weather sentence still appears in the notification — last, labelled "It says:",
because it is context. The decision sits above it in machine-generated fields.

A digest supplied by the caller is ignored. An agent that could choose its own
digest would be signing its own summary.

## Rule 2: a credential fill is for one origin

    asked for: https://app.pandastack.io
    page is:   https://app.pandastack.io.evil.example
    result:    refused before a character is typed

This needs no agent compromise at all: a logged-in browser, one tab redirected, and
a password typed into the wrong site. Origin is scheme + host, or refused — a
request carrying a path is rejected rather than silently narrowed.

## Rule 3: the secret never enters the conversation

The tool surface is one call:

    vault_use(account, origin, selector, purpose)

It asks, waits, and hands the released secret to `cdp-fill.js` on **stdin**. The
child inserts it with `Input.insertText` and prints what it did, not what it typed.
The tool result contains a sentence; the model never holds the string.

Consequences worth stating plainly:

- A prompt injection cannot exfiltrate what it never sees. "Print the password" has
  no password to print.
- A later summarisation or compaction cannot carry it, because it was never in the
  context being summarised.
- The effect is closed. There is no `effect` parameter on the tool, so the only
  thing it can ask for is a fill of a named account into a named field on a named
  origin.

## Rule 4: whoever approves cannot be the party being approved

    guest  → POST /request, /redeem        TCP 127.0.0.1:7788, reached as 10.0.2.2
    human  → GET /list, POST /approve      unix socket in ~/.local/state/fauxmarchy

The guest has no path to the socket, so `POST /approve` on the TCP listener answers
404 even with a valid token, and a test holds it that way. Likewise the ntfy relay:
the reply topic is write-only for the phone and the guest holds no credential for
either topic.

The agent cannot approve its own request because the transport for approval is not
reachable from inside the machine it runs in.

## Rule 5: one question at a time

An approval is one use and dies two minutes after it is given. An unanswered request
expires after five. A second request for the same account supersedes the first
pending one.

The reason is human: a queue of five identical prompts teaches the reader to tap
Approve without reading, and then the digest stops mattering.

## Rule 6: the key lives where the finger is

The desktop gate was never an approval — it was GPG unlocking the store so the *host*
could decrypt. Two gates for one login, and the only knob on it is a cache TTL, which
trades security for convenience in a straight line.

So the host stops holding the key. In sealed mode:

    asked:    { id, nonce, to: age1... }        published to the topic
    phone:    fingerprint → decrypt → seal to `to` → POST "sealed <id> <nonce> <box>"
    host:     age -d → one redemption → forgotten

and an unsealed `approve` is refused, because a body the relay can write is not an
authorization. Deny stays unsealed: it fails closed, so a forger can waste a request
but cannot authorize one.

    relay reads:  ciphertext, an account name, an effect, a digest
    relay cannot: open the box, mint an approval, or replay one (ids and nonces are
                  fresh, and a box names the request it was minted for)

Verified against real `age` 1.3.2 with `pass_command` pointed at `/bin/false`, so the
run would have failed if the host had tried to read the store:

    request → published, no Approve button
    unsealed approve   → state stays pending
    box for another id → state stays pending
    sealed answer      → approved, secret delivered
    redeem             → exactly the phone's secret, 29 chars
    redeem again       → 409
    wrong effect       → 403 digest_mismatch
    audit              → unsealed_approve_refused → sealed_wrong_request →
                         approved(delivered) → redeemed → digest_mismatch

## What this no longer costs

- No TTL to tune: the fingerprint is per use, and nothing is cached.
- No passphrase at the desktop: the host cannot read the store at all.
- The phone is now the single holder of the agent path. Lose it and the agent stops
  until you re-pair — your store is not lost, since GitHub has the ciphertext and the
  desktop key still works.

## What this does not do

- **It gates secrets, not capability.** Codex runs with passwordless sudo in the
  guest. Anything the sandbox can do, it can do without asking. The VM is the
  boundary; this is not.
- **A released secret belongs to the guest for that moment.** Guest-side typing is
  hygiene against prompt injection, not a containment boundary against a machine the
  agent controls. Where a provider offers a scoped, expiring token, prefer it: the
  provider then enforces the blast radius, and a burned token is revocable.
- **The phone's GPG key is protected by the device, not by a passphrase.** The
  fingerprint is a human gate in front of an app-sandboxed key, not a cryptographic
  unlock of it. If that is not enough, protecting the key with a passphrase in Termux
  is possible and costs one prompt per session there.

## Where the seams are

    host/vault/broker.js            state machine, two listeners
    host/vault/digest.js            canonical form, origin normalisation
    host/vault/transport/ntfy.js    publish question, poll replies
    host/vault/fx-vault.js          the human's CLI: list, approve, deny, watch
    services/extensions/vault.ts    the agent's one tool
    services/extensions/vault-client.js  token from tmpfs, HTTP to 10.0.2.2
    services/interface-service/utils/cdp-fill.js  stdin secret → typed, origin-checked
    host/vault/sealed.js            age keypair, box framing, nonce binding
    phone/fx-approve                Termux: poll, fingerprint, decrypt, seal, post

A phone transport other than ntfy is one file: publish a question, poll for an
answer, call `decide()`. Telegram long polling, a Gmail reply thread, or a Tailscale
passkey page all fit that seam — the state machine does not know which one answered.

## Open questions

1. Do we want a second, non-ntfy phone transport for when a relay is unwanted — the
   same three verbs over Tailscale instead of a push service?
2. Should the notification carry a one-tap "open fx-approve" intent, so the phone
   does not have to be polling in a terminal?
3. Should run-now approvals (a queue item pulled forward) also be digest-bound? They
   currently carry the prompt text and no effect.
