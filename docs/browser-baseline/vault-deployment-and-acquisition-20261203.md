# Vault deployment correction and protected acquisition design

This record supplements
[`vault-e2e-20261203.md`](./vault-e2e-20261203.md). All values used in the
checks below were synthetic. No real store entry, token, historical conversation,
or Bitts state was opened or changed.

## Deployment correction

`services/build.sh` already bundles `cdp-fill.js` into
`services/dist/interface-service/utils/cdp-fill.js`. The omission was in the
CLI's guest deployment procedure: `cli/src/commands/build.ts` uploaded and
verified `cdp-eval.js`, `cdp-input.js`, `browser-harvest.js`, and
`html-to-markdown.js`, but not `cdp-fill.js`.

The correction introduces one `SUPPORTING_UTILS` manifest and uses it for both
the upload loop and the in-guest required-artifact check. The new CLI regression
test asserts that the compiled credential-fill helper is in that manifest. This
keeps a successful bake from silently producing a guest in which the existing
`vault_use` extension cannot run.

The correction does not rebuild the golden image. The compiled helper was rebuilt
locally from the corrected source with the repository's installed esbuild binary,
then passed `node --check`; the resulting bundle contains the `page.targetId ||
page.id` compatibility path and bundles its WebSocket dependency. The reproducible
local control is:

```text
cli/node_modules/.bin/esbuild services/interface-service/utils/cdp-fill.js \
  --bundle --platform=node --target=node22 \
  --outfile=services/dist/interface-service/utils/cdp-fill.js \
  --format=cjs --minify \
  --external:bufferutil --external:utf-8-validate
node --check services/dist/interface-service/utils/cdp-fill.js
cd cli && npm run typecheck && npm test
```

The CLI suite passed 8/8 tests.

## Same-operation control

[`scripts/vault-same-operation.js`](../../scripts/vault-same-operation.js) is a
sanitized local control, not a replacement broker. In one process it:

1. starts the existing `createBroker` and guest HTTP listener with an in-memory
   synthetic account;
2. uses the existing `vault-client` request and redemption calls;
3. approves the exact existing effect;
4. sends the redeemed value to the compiled existing `cdp-fill.js` helper; and
5. asks real headless Chromium for a boolean equality and field length.

The output from the preserved run was:

```json
{"request":"approved","redemption":"secret-used-once","helper_exit":0,"exact_destination_equality":true,"destination_length":30,"model_visible_value":false}
```

The script never prints the synthetic value. This demonstrates exact destination
equality in the same broker-to-helper operation, but it is explicitly a host-side
control: it does not claim that the value entered a guest or a Codex transcript.
The earlier fresh Codex `vault_use` execution and its sanitized transcript remain
recorded in `vault-e2e-20261203.md`.

## Guest result

The existing `browserbaseline` agent was checked before lifecycle operations and
reported stopped. A single attempt to start that existing disposable agent failed
at QEMU with a write-lock error on its disk. No QEMU process or guest listener was
visible to the host-side checks afterwards. No lifecycle repair, alternate VM,
golden-image rebuild, or guest file mutation was attempted in this task.

Therefore the packaged-helper validation in the actual guest remains **untested
in this run**. The source correction and local compiled-helper control are
positive evidence; they are not evidence that the corrected artifact has already
landed in `browserbaseline`.

## What the existing broker can reuse

| Existing mechanism | Reusable boundary | Limitation for acquisition |
| --- | --- | --- |
| `host/vault/broker.js` | Account allowlist, origin binding, effect digest, approval state, TTL, one-use redemption, metadata-only audit | No acquisition or secure-write operation; it reads an existing account on redemption |
| `host/vault/sealed.js` | Phone can deliver a newly issued value as an age-sealed, request-bound, one-use answer | Delivers to one redemption; it does not persist a new account |
| Guest/Unix listeners in `broker.js` | Guest can request/redeem; approval remains outside the guest | The guest still controls its own general capabilities |
| `passReader()` | Host-side account lookup with path validation and no model result | Read-only seam; no `pass insert` or provider adapter exists |
| `vault.ts` / `vault-client.js` | Closed `cdp-fill` effect, stdin handoff, status-only result | Consumer is specifically a browser password field, not a database or generic MCP sink |
| `cdp-fill.js` | Origin check, CDP fill, nonsecret confirmation | Once released, the guest remains capable of observing or abusing its own browser |

The source therefore supports protected *use* of an already stored credential and
one-use sealed delivery. It does not support protected acquisition and storage of
a newly issued credential, nor does it provide a safe generic database/MCP
consumer. That behavior is unimplemented, not inferred from the browser result.

## Least-complex protected acquisition design

The proportionate next design is an external host- or phone-side issuer adapter,
not a new broker and not a model-visible `get_secret` tool:

1. An authorized operator or provider-specific adapter obtains the newly issued,
   preferably scoped and expiring credential outside the guest and outside the
   model context. If the provider requires an agent request, the future request
   must name the account, issuer, consumer, target, and purpose; it must not ask
   the model to handle the returned value.
2. For a reusable account, the adapter writes the value through the existing host
   credential-store workflow, with a predeclared account path and restrictive file
   permissions. The current broker can then reuse `passReader()` and all of its
   existing approval, digest, origin, TTL, and single-use rules. The broker itself
   should not become a second persistent store.
3. For a one-use value, the phone-side flow can use the existing sealed-answer
   framing: the phone decrypts or receives the value, seals it to the broker's
   pinned age identity, and binds it to the exact request nonce. The existing
   broker can redeem it once without a host-side store key. This is delivery, not
   persistence.
4. Browser consumption continues through the existing closed `cdp-fill` effect
   and stdin path. A database or MCP consumer must be a separate predeclared
   closed-effect adapter, preferably host-side so the guest cannot read the
   credential. It should accept the value through a pipe or descriptor, perform
   the named operation, and return only a status/result that contains no
   credential. A generic MCP argument carrying the value would violate the
   confidentiality goal.

The authorization boundary is the human/provider authorization for issuance plus
the broker's exact effect authorization for use. The confidentiality boundary is
the provider/phone, host store or sealed box, broker memory until one redemption,
and the consumer process. The model-visible boundary contains only account and
target handles, purpose, approval state, nonsecret status, and sanitized errors.
Audit records may retain request, account, target/origin, effect digest, decision,
and outcome metadata, but never the value or a value-bearing error.

This design reuses the existing state machine, sealed framing, transport split,
store read seam, and browser handoff. It deliberately leaves acquisition and a
database/MCP consumer adapter unimplemented until a concrete issuer and consumer
authorization are selected.
