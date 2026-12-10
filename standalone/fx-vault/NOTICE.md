# Origin and license

This development package extracts the credential broker and phone companion
from [Fauxmarchy](https://github.com/benJephunneh/fauxmarchy) at
`720bf3e5ec9223f8fa4bb924c7391142dbc15849`. Fauxmarchy derives from
[Open Computer](https://github.com/Mintplex-Labs/open-computer) by Mintplex
Labs and its contributors. The existing AGPL-3.0 license and applicable
copyright and corresponding-source obligations are retained. This extraction
does not assert endorsement or change ownership of earlier work.

The extracted files are modified for independent packaging, namespaced
development configuration, and guarded startup. No runtime credentials or
personal state are included.

| Source path | Source blob |
| --- | --- |
| `host/vault/broker.js` | `7d545149764236cf43c13d404190c3d96aa2c53f` |
| `host/vault/digest.js` | `7269191d2b7e539a8ac4da3a0fca9b02b0dc935a` |
| `host/vault/sealed.js` | `4031cefee221c7205fc846b14e460bc5dfe3a1de` |
| `host/vault/transport/ntfy.js` | `d5dabaf5277583b246fbe1df899c7f610638f5c6` |
| `host/vault/fx-vault.js` | `80ed030e90414a576474a4f340a594a7fb6191f9` |
| `host/vault/ntfy/server.yml` | `50f0c863d752d16868eff852e4724cee3e2b8a2d` |
| `host/vault/systemd/fx-vault.service` | `c8c32400c452b2e4ca26479e86bd087f9f3fda32` |
| `phone/fx-approve` | `46dcc7e529ded2061138367807d48b7a24bc57cb` |
| `services/test/vault.test.js` | `423e0e6a311407244e84aae92bdb4da36c3b8202` |
| `services/test/vault-digest.test.js` | `ca7c41982d707f03b9d53ab574f41886c7a93cdc` |
| `services/test/vault-sealed.test.js` | `f693dd1e574260a59189b3ee109b3ec4a6f19061` |
| `LICENSE` | `29ebfa545f5580919a4e884d7014d7a3eb2df762` |
