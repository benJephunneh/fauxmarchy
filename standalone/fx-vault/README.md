# fx-vault

A proposed independent Omarchy credential plugin, developed from Fauxmarchy's
existing `pass` broker and phone companion. It is intended to permit an
ordinary user, or an agent working on his behalf, to authorize a browser
or terminal credential operation from his phone. It is not a replacement
password manager: the user's normal `pass` store and GPG practices remain
the basis of credential storage.

**Development baseline, not a live credential service.** This first stage
extracts the existing broker, effect binding, encrypted-reply transport,
human CLI, and Termux companion into a package that can be tested without
Fauxmarchy. Production broker startup and phone operation are deliberately
disabled until [the authorization defects](SECURITY.md) are corrected.
The original Fauxmarchy runtime is unchanged. The service template and
relay configuration are retained as reference material, not deployment
instructions. No Omarchy widget or consumer migration has been implemented.

## Test independently

Use Node.js 22 or later, Bash, and `age` (including `age-keygen`). On
Omarchy, these are available through its package manager. The tests use
synthetic values and ephemeral files and sockets; no network relay, phone,
GPG key, or real password store is needed.

```sh
npm test
```

The test suite includes the extracted broker, effect-digest, relay, and
sealed-answer regressions, plus a synthetic round trip using real age
encryption. The tests characterize existing behavior, including known
unsafe legacy approval behavior; passing them does not establish security.

To stage the package independently of the source checkout, use an unused
directory whose parent already exists:

```sh
bash install.sh --prefix /tmp/fx-vault-dev
cd /tmp/fx-vault-dev
npm test
```

The installer copies an explicit development-file allowlist. It neither
reads nor changes `~/.password-store`, nor installs or enables a systemd
unit, creates persistent keys, or registers a plugin with the desktop.
It refuses existing destinations.

## Development sequence

1. Extract and test the independent package (this stage).
2. Authenticate the paired broker's requests and paired phone's decisions,
   bind them to the exact action, and establish independent approval authority.
   Address concurrent redemption, consumer identity, and secret-delivery bounds.
3. Establish independently installed host service and Omarchy management
   interface; test a physical phone with synthetic credentials.
4. Add closed terminal authentication consumers and protected acquisition
   into ordinary `pass` storage. Use provider-native OAuth/device flows
   or supported input mechanisms where possible.
5. Demonstrate Fauxmarchy consuming the external service, including absence
   and refusal paths, before retiring the original broker.

The repository working name is provisional. See [NOTICE.md](NOTICE.md)
for extraction provenance and licensing. The preserved `fauxmarchy:v1`
wire framing is a legacy compatibility detail, not the final authenticated
protocol.
