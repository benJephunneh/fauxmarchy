# fx-vault

A credential broker for the Fauxmarchy guest. The agent can ask to use a password;
it cannot hold one.

## Why it exists

The guest is a machine an agent has root on. Any password placed there is in every
backup, every `--keep-home` copy, and every prompt that reads it — and an agent that
holds your `pass` passphrase has converted one approval into a standing permission.
So the password stays on the host, `pass` runs on the host, and the guest gets only
a way to ask.

## Shape

    guest ── asks ──▶ 127.0.0.1:7788 (reached as 10.0.2.2)   /request, /request/:id, /redeem
    you   ── decides ─▶ unix socket in ~/.local/state/fauxmarchy   /list, /approve/:id, /deny/:id

The guest has no path to the unix socket. That is not a policy the broker enforces;
it is a shape it cannot express. `POST /approve` on the TCP listener returns 404
even with a valid token, and a test holds it that way.

## What an approval covers

An approval is for an **effect**, not for a sentence:

    { account, origin, effect: { tool, argv } }

The broker computes `sha256` over those fields itself — a digest supplied by the
caller is ignored, because a signature on the agent's own summary proves nothing.
Redemption repeats the fields, the broker recomputes, and anything that is not the
approved effect is refused as `digest_mismatch`.

`origin` is scheme+host or nothing. A credential fill for `app.pandastack.io`
cannot be typed into `app.pandastack.io.evil.example`, which is an attack that
needs no agent compromise at all.

An approval is one use, expires two minutes after it is given, and an unanswered
request dies after five. Five identical questions collapse into one, so the list
stays short enough to read.

## Honest limits

- **It gates secrets, not capability.** The agent has passwordless sudo in the
  guest; the VM boundary is what contains it, not this.
- **A released password is only as safe as the guest.** Keeping it out of the
  model's context defeats prompt-injection exfiltration; it does not defeat a
  keylogger inside a machine the agent controls. Where a service offers a scoped
  token, prefer that — the provider then enforces the blast radius.
- **A public relay is weak.** On ntfy.sh the topic name is the only secret. Use the
  self-hosted config in `ntfy/server.yml`, where the reply topic is writable only by
  the phone's account and the guest has no credential for either.

## Install (host)

    # 1. Config: which accounts the guest may ever ask about
    install -d -m 700 ~/.config/fauxmarchy
    cat > ~/.config/fauxmarchy/vault.json <<'JSON'
    {
      "port": 7788,
      "ttl_seconds": 120,
      "accounts": {
        "pandastack": { "path": "web/pandastack", "origin": "https://app.pandastack.io" }
      },
      "answer_mode": "sealed",
      "transport": { "type": "ntfy", "base_url": "https://ntfy.example.invalid",
                     "topic": "fx-vault", "reply_topic": "fx-vault-reply",
                     "token": "REDACTED", "action_token": "REDACTED" }
    }
    JSON

    # 2. The token the guest presents (0440 into tmpfs at every `up`)
    head -c 32 /dev/urandom | base64 > ~/.config/fauxmarchy/vault.token
    chmod 600 ~/.config/fauxmarchy/vault.token

    # 3. age, if you will use sealed answers (the phone flow)
    sudo pacman -S age

    # 4. Run it as a user unit, so it shares your gpg-agent.
    # The template assumes the default installed product location.
    # Adjust Documentation and ExecStart for a custom installation.
    mkdir -p ~/.config/systemd/user
    cp ~/.local/share/fauxmarchy/host/vault/systemd/fx-vault.service ~/.config/systemd/user/
    # Confirm the installation path in ~/.config/systemd/user/fx-vault.service first.
    systemctl --user daemon-reload && systemctl --user enable --now fx-vault

    # 5. Ask for one thing, by hand, before letting an agent ask
    fx-vault list

`up` injects the token into the guest at `/run/fauxmarchy/vault.token`. Nothing is
baked; a rebake cannot take the token away, and no image copy contains it.

## Sealed answers: the phone holds the key

The host reading `pass` means the host needs an unlocked GPG key, which means a
pinentry at the desktop *and* an approval — two gates for one login, and the only way
to soften it is a cache TTL, which trades security for convenience in a straight line.

So the host stops decrypting. In `answer_mode: "sealed"` the broker owns an age
keypair and nothing else:

    phone:  fingerprint → git pull → pass show (decrypts there)
            → age -r <host public key> → POST "sealed <id> <nonce> <box>"
    host:   age -d -i broker.agekey → one redemption → forgotten
    relay:  ciphertext

An unsealed `approve` is **refused** in this mode, because a body the relay can write
is not an authorization. `deny` stays unsealed: a false denial fails closed.

Pair the phone with:

    fx-vault pubkey

That key is public; the phone pins it and refuses a request that names a different
one. `age` is the only new dependency (`pacman -S age`), and the phone half lives in
`phone/`.

## Adding an account

One line in `vault.json`, then restart the unit. `origin` is optional; without it
the account is not bound to a site and the approval shows the origin the guest
claimed. With it, the guest cannot claim another.
