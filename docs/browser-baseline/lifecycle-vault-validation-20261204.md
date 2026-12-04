# Lifecycle and packaged vault validation — 2026-12-04

This is sanitized evidence from the disposable `browserbaseline` guest. The
checkpoint used for implementation was
`a086c25772d91bde1db17f4f6b360e7af5a12f9d`. No real credential, token, store
entry, historical contaminated transcript, Bitts artifact, or golden-image
build was used.

## Lifecycle correction

`inspectVm` previously returned `stopped` when a pidfile named a live,
unrelated/reused PID, even if `qemu-img` could not establish disk ownership.
It now returns `unknown` for held or unresolved disk state and retains the
pidfile. `startVm` no longer removes the pidfile or monitor socket before it
owns the exclusive `.start.lock`; cleanup happens only after the locked
reinspection remains safely stoppable.

The two new deterministic tests cover both cases:

- a reused PID plus an uninspectable disk remains `unknown`;
- start-lock contention leaves both stale tracking artifacts untouched.

## Validation

- `cli`: `npm run typecheck` passed.
- `cli`: `npm test` passed, 52 tests.
- service vault/browser regression subset passed, 25 tests.
- restored guest status: QEMU identity matched its pidfile; the interface
  service was reachable; Codex was selected, logged in, and its MCP bundle was
  discovered.
- normal host `fx-vault.service` was restarted after the synthetic run and the
  guest received its normal host-injected token again. Temporary routing keys
  were removed.

## Packaged vault trial

The first real guest Codex attempt reached broker approval and redemption but
reported `MODULE_NOT_FOUND` for `/opt/open-computer/interface-service/utils/cdp-fill.js`.
This demonstrates the packaged deployment defect independently of broker
authorization. The already-built helper was copied into the disposable guest
overlay over SSH; the golden image was not rebuilt. Its guest file metadata and
SHA-256 matched the host build artifact.

The final trial used the actual guest Codex harness and the actual
`open-computer.vault_use` MCP tool:

- tool calls: 1 (`open-computer.vault_use`);
- broker events: request, synthetic approval, one redemption;
- Codex-visible result: sanitized success only;
- concurrent guest CDP verifier: `exact_destination_equality: true`,
  `destination_length: 30`;
- no raw credential value was returned to Codex or printed by the verifier.

The final interface-service usage response reported one turn and one tool call,
with `toolArgCharsTotal: 151`, `toolResultCharsTotal: 239`,
`inputTokensEstimated: 60`, and `outputTokensEstimated: 63`. The same response
reported `inputTokensReported: 634008` and `outputTokensReported: 1968` from
the proxy usage accumulator. The fresh trace contained no raw `turn.completed`
usage object, so the reported counters are retained as available metadata,
not reinterpreted as a per-turn token total.

Fresh-artifact scans found zero occurrences of the synthetic credential canary
and zero occurrences of the synthetic broker-token canary in the final guest
trace. The Codex transcript contained only the tool request and sanitized
success text.

## Remaining boundary

This validates the existing broker/client/helper path for an already-stored
synthetic account. It does not validate acquisition of a newly issued
credential, and it does not claim protection from a compromised guest that can
observe the browser or intercept the destination after release.
