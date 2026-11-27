# The phone's half

`fx-approve` runs in Termux. It reads the same pass store you keep on GitHub, asks
for your fingerprint, decrypts the entry there, and sends the secret **sealed to the
host's public key** — so the host never holds the store's key and never asks you for
a GPG passphrase.

    phone: git pull → fingerprint → pass show (local decrypt)
           → age -r <host key> → POST "sealed <id> <nonce> <box>"
    host:  age -d -i broker.agekey → type it → forget it
    relay: ciphertext, an account name, and an effect

The fingerprint is the only gate. That is the point: the pinentry at the desktop
disappears because the desktop no longer decrypts anything.

## Setup

On the phone (Termux, from F-Droid — the Play build is crippled):

    pkg install termux-api git gnupg age jq curl
    # and install the Termux:API app itself, or termux-fingerprint does nothing

    # the store, encrypted as it already is
    git clone <your pass remote> ~/.password-store
    gpg --import /path/to/your-key.asc

    mkdir -p ~/.config/fx-approve ~/.local/bin
    cp fx-approve ~/.local/bin/ && chmod +x ~/.local/bin/fx-approve

    cat > ~/.config/fx-approve/config <<'CONF'
    FX_RELAY="https://ntfy.example.invalid"
    FX_TOPIC="fx-vault"
    FX_TOKEN="the-phone-accounts-token"
    FX_BROKER_KEY="age1..."                 # from 'fx-vault pubkey' on the host
    FX_PASS_DIR="$HOME/.password-store"
    CONF
    chmod 600 ~/.config/fx-approve/config

On the host, put the same public key in the broker's config? No — the host generates
it. Read it once with `fx-vault pubkey` and type it into the phone. After that the
phone refuses any request that names a different key, which is what stops a hostile
relay from pairing itself.

Run it:

    fx-approve watch          # in tmux, or under termux-job-scheduler
    fx-approve once           # one pass, for testing
    fx-approve deny <id> <nonce>

## What this trades

- **The phone now holds a key to your store.** It is the same key your desktop has,
  protected by the same passphrase — but on a device that is with you. The GPG key in
  Termux is stored under the app sandbox with the device's own encryption; the
  fingerprint is the human gate, not a cryptographic one. If you want the key itself
  passphrase-protected on the phone too, `git config` and `gpg-agent` will ask once
  per session — slower, and the choice is yours.
- **Lose the phone and the agent stops.** Your store is not lost (GitHub has the
  ciphertext, the desktop key still works), but re-pairing means a fresh clone and a
  new key import.
- **A request you miss stays pending for five minutes.** It does not auto-approve,
  and the agent is told it is still waiting.

## Why not an app yet

The protocol is three verbs and one sealed blob. An app would make it prettier, and
would need the same three verbs underneath — so the script is the cheaper way to
find out whether the flow is right. If it is, the app is a wrapper, not a redesign.
