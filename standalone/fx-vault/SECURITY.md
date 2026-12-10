# Security status

This is an extraction baseline. Do not pair a real phone, connect a real
password store, enable the reference service, or deploy the reference relay.
The existing state machine remains useful for tests; its historical comments
and tests describe the original VM-specific contract, not a security claim
for an ordinary host account.

The next authorization revision must establish all of the following before
live credential service activation:

- Authenticate both directions of pairing independently of the relay.
  Encryption to a public recipient key alone does not authenticate the phone,
  and a pinned recipient key alone does not authenticate the request. Bind
  the authenticated decision to request identity, nonce, expiry, exact
  effect, account, and authorized consumer. Test substitution and replay.
- Do not treat the local approval socket of a process under the user's UID
  as independent authority from unrestricted agents under that same UID.
  Separate request authority from approval authority; distinguish protection
  against accidental model disclosure from actual hostile-process isolation.
  The plugin must not interfere with ordinary direct pass use or claim to
  constrain it by installation alone.
- Keep one-time redemption atomic across concurrent callers; bind access
  to distinct consumers and permitted accounts. Refuse expired, denied,
  unknown, and mismatched requests; do not permit local approval to bypass
  phone-required policy.
- Never put real secret values in prompts, stdout intended for the model,
  logs, command-line arguments, or reusable shared manifests. Raw delivery
  to a consumer is not containment against a compromised consumer or a
  process with equivalent OS privileges. Retained CLI sessions have their
  own authority and lifetime.
- Validate the phone's actual biometric interaction, credential read,
  authenticated reply, and refusal paths with synthetic data on a physical
  device. The existing Termux fingerprint prompt gates a script, not a
  hardware-backed cryptographic unlock of its GPG key. Verify exact input
  fidelity and failure behavior before using a real store.

Newly issued credential acquisition and secure insertion remain separate
from the original stored-password fill workflow. No automatic credential
migration, live provider authentication, or change to the original
Fauxmarchy installation is part of this phase.
