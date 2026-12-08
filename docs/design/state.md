# Design: portable state without a multi-gigabyte archive

Status: agreed 2026-11-22. The first slice is implemented — `record_state`,
baseline, `state check`, journal + materialised view, and blobs by hash. Private
archive transport and the separate shareable recipe transport are implemented;
version-2 directory recipes now apply and verify their declared capabilities in
the guest. The question this answers: a
guest's disk is a block-level diff against one base image, so it cannot be paired
with a different Omarchy and it is 5 GB to copy. Both of those are properties of
*how* state is stored, not of the state itself.

## The idea in one sentence

Record what the machine is *supposed to be*, and why, in a small text file that
each subsystem extends; restore by having an agent converge a fresh image to it
and verify the result — keeping bytes only for things that are irreducibly bytes.

## Three tiers, by nature

| Tier | What | Where it lives | Size |
|---|---|---|---|
| Derivable | packages, systemd units, theme, wayvnc, `/etc`, provisioning | the repo (`master/setup/`) | zero |
| Declarative | mail account, model/effort, connections, plugins enabled, keybinds, preferences | the manifest, with `why` | kilobytes |
| Data | plugin source, `~/workspace` repos, transcripts, deliverables, documents | content-addressed blobs, referenced by hash | whatever it is |

The tier decides the mechanism. Putting a plugin's source in prose means a
restore *regenerates* the plugin rather than restoring it; putting a package list
in blobs means a 5 GB archive for 40 package names.

## The manifest is a journal, materialised

Write-ahead journal (append-only, from two writers) and a derived view a human
and an agent can read:

```
~/.fauxmarchy/
  journal.jsonl        append-only events, the truth
  state.yaml           materialised view, regenerated, never hand-edited
  blobs/<sha256>       content-addressed payloads
  baseline.json        inventory captured at agent creation
  recipe-draft.json    persistent identity for a recipe developed after creation
```

```jsonl
{"ts":"2026-11-22T14:02:11Z","writer":"agent","area":"mail","key":"address",
 "value":"agent@agentmail.to","why":"agent needs to receive signup mail itself",
 "verify":"agentmail inboxes list | grep -q agent@agentmail.to"}
{"ts":"2026-11-22T14:09:03Z","writer":"service","area":"model","key":"effort",
 "value":"medium","why":"chosen in the config panel"}
```

Two writers exist because both make changes: the agent (installs, configs it
edits) and the service (the UI's own settings — mail, model, plugin toggles). The
service is the only one that knows what the UI did; the agent is the only one that
knows what a shell command did.

Append-only is what makes two writers safe. Conflicts show up as two events with
the same `area/key`; the view takes the later one and the journal keeps both, so
"why did this change?" is answerable later. Compaction is a separate operation
that drops superseded events for a key, never across keys.

Materialised view:

```yaml
# state.yaml — generated from journal.jsonl
mail:
  provider: agentmail
  address: agent@agentmail.to        # credential is NOT here
  why: agent needs to receive signup mail itself
  verify: agentmail inboxes list | grep -q agent@agentmail.to
model: { slug: gpt-6-luna, effort: medium }
plugins:
  database-manager:
    source: blob:sha256:3f9c…        # the code, not a description of it
    bar: right
    why: built during the 2026-11-20 test; kept because it works
    verify: omarchy plugin validate database-manager
```

## Who is obliged to record, and how it is enforced

Four layers, each covering the previous one's blind spot.

1. **`AGENTS.md`** (both paths Codex reads): after installing software, changing a
   setting, or settling a preference, record it. This is the obligation.
2. **A skill**: the craft — what counts as settled, how to write a `verify` that
   fails when the state is wrong, when a plugin records its own slice instead of
   the agent recording it on its behalf.
3. **An MCP tool** `record_state({area, key, value, why, verify, artifacts?})`:
   validates the shape, appends the journal event, refuses anything that looks
   like a secret, and copies artifacts into `blobs/`. The agent never hand-writes
   YAML — structure beats prose.
4. **`state check`: drift detection.** The layer that does not trust any of the
   above.

```
baseline = inventory at agent creation (pacman -Qqe, hashes of ~/.config/**,
           enabled units, bar entries, plugin symlinks)
now      = the same inventory
declared = what the manifest claims
drift    = now − baseline − declared
```

The inventory also discovers full pacman versions and repositories, user/system
Flatpaks, global npm packages, and executable files in common home-local bin
directories. Discovery is evidence only. It does not opt a capability into a
shareable recipe, and unsupported reconstruction is reported explicitly.

Baseline is what stops the detector crying wolf about everything provisioning
installed. Anything left in `drift` was changed by someone and written down by
nobody. The chat box shows it as a badge (*3 unrecorded changes*); the agent's
next turn receives one line naming them and the choice — record or revert.

## Restore: converge, then verify

```
fresh image (derivable, from the repo)
  → attach a version-2 directory recipe + blobs
  → resolve exact dependencies and apply owned files
  → each recipe verification command runs in the guest
  → report: archive integrity + installed functionality
```

The report is the product, not the claim of success. An entry whose `verify`
fails is surfaced with its command and output; an entry with no `verify` is
marked unverifiable rather than assumed good. This is why the design asks for
verifiable entries and why `record_state` nudges: *how would a fresh machine
prove this is true?*

Version-1 archive recipes remain declarative and require the caller to converge
their entries. Version-2 directory recipes are deterministic about the files
they own and record resolved package versions; personal files outside that owned
set remain untouched. Two restores may still differ in details no `verify`
covers — a check is evidence, not a claim of universal equivalence.

## Redaction

Secrets are named, never stored: `credentials: [codex-oauth, agentmail-key]` says
what must exist, not what it is. Rules:

- `record_state` rejects values matching known credential shapes and refuses keys
  named `password`, `token`, `key`, `secret`, `auth`.
- Tokens live in the usual places (`~/.codex/auth.json`, the keyring) and are
  re-obtained on restore by logging in.
- Blobs are content-addressed but not encrypted; anything sensitive must not
  become a blob.

### Agent-held passwords (parked)

Letting the agent keep passwords for itself in `pass`, restricted to services
whose login is the agent's own address, is parked rather than adopted. `pass` is
GPG over files, so the agent needs the private key *inside the guest*, and
anything in the guest can decrypt what the agent can: the restriction is then
self-enforced by the agent and the key itself would ride in any backup. The
direction that keeps the rule honest is a host-side store the guest never holds,
a scoped revocable token instead of a password, or a one-time value injected at
the moment of use. Revisit when the agent needs a login a token cannot cover.

## Plugin-owned slices

A plugin ships its own `state.json` (and its code as a blob or a git remote).
Fauxmarchy's backup is the union of the manifests it can find, plus the journal.
The plugin contract:

- declare what it owns, in its own file, with a `verify`
- never store credentials in it
- survive being restored onto a version it never saw

The database manager therefore carries its connections list; Fauxmarchy carries
"the database manager is installed, from this source, on the right of the bar".

## Private archives and shareable recipes

Private state archives and public recipes are different formats and different
trust boundaries. `state export/import` carries the complete private manifest,
including journal history and baseline inventory, and is suitable only for a
trusted owner. A recipe carries only entries explicitly recorded with
`shareable: true`, plus the blobs those entries reference. It never carries the
journal, baseline, timestamps, writers, unmarked personal state, home volume, or
credentials. Credential-shaped values are rejected again while a recipe is
validated; opt-in is not permission to publish a secret.

Recipe lifecycle commands are:

```
./open-computer recipe init agent ./recipes/demo          # export an installed v2 directory, refusing overwrite
./open-computer recipe export agent ./recipes/demo        # export/refresh an operational v2 directory
./open-computer recipe install fresh-agent shared.recipe.tar.zst
./open-computer recipe update lived-in-agent shared.recipe.tar.zst
./open-computer recipe export agent [shared.recipe.tar.zst]
./open-computer recipe verify shared.recipe.tar.zst
./open-computer recipe diff agent shared.recipe.tar.zst
```

An ordinary agent can become the source of an operational recipe after it has
been developed. `oc-state recipe discover --json` shows what changed and what
is not selected. Use `oc-state recipe select-software` for a verified package
manager installation and `oc-state recipe select-file` for a configuration,
skill, integration, or deliberately chosen artifact. Export then combines
those selections with current exact dependency versions, file digests and
guest-side verification commands. A refresh reconciles retained capabilities
with new selections and journalled deliberate removals, while preserving
applicable verification instructions. Discovery is private to the guest's
`discover`/`check` reports; unselected package names, paths and contents are
not exported. Selected but unsupported home-local software is reported in the
manifest's `unresolved` requirements instead of being silently omitted.
User-scoped Flatpaks and home-scoped npm packages retain their install scope
during reconstruction, including a home-relative npm global prefix when one is
configured.

`install` accepts a fresh or baseline-only agent and is idempotent for the same
recipe. `update` changes only entries owned by that recipe; unmarked personal
entries are preserved, and removed recipe entries are removed from the
recipe-owned view. Both operations validate every artifact digest and write the
new state through a same-filesystem, locked transaction. A crash leaves the
previous state or a complete staged state recoverable before another import.
The archive reconstructs the declarative manifest and artifacts. For an
operational directory recipe, use the host workflow:

```
./open-computer verify ./recipes/demo
./open-computer install ./recipes/demo fresh-agent
./open-computer verify ./recipes/demo fresh-agent
```

The guest stores the persistent recipe id and resolved dependency versions in
`~/.fauxmarchy/recipe-install.json`. A later install/update with another id is
refused. File replacement is per-file atomic with rollback on failure, and an
existing target without matching ownership is treated as personal state rather
than overwritten. The host directory installer ignores cloned-repository
metadata such as `.git` while packaging only manifest-listed files. Verification
of a named agent requires that the agent already exists; it never creates one.

The private commands remain:

```
./open-computer state export agent > agent.state.tar.zst   # journal + blobs + baseline
./open-computer state check agent                          # drift report
./open-computer state import agent <archive>               # materialise into a fresh agent
```

The archive is kilobytes for a declarative-only machine and as large as its data
tier when a workspace holds real files — never 5 GB of system blocks.

Export contains only the manifest files and content-addressed blobs. Import
accepts a fresh or baseline-only state directory and rejects existing recorded
changes or artifacts; it never overwrites a lived-in manifest. Neither command
copies the home volume or credentials. Import materialises the recipe, after
which the agent applies entries in dependency order and runs their `verify`
commands when the version-2 operational form is used.

## What this cannot cover

- **Hand changes nobody recorded.** Drift detection narrows this to "we can see it
  and it is unrecorded", not to zero.
- **Bytes you did not put in the data tier.** A dataset downloaded to `/tmp`, a
  root-level change outside the inventory — gone.
- **Determinism.** A reconciled machine is equivalent, not identical. Accepted
  2026-11-22: the manifest's job is intent, not bit-identity.
- **Restore cost.** Minutes and some token spend, versus copying a file.

## Non-goals

- Not a general backup tool for the host. This is state, not data protection.
- Not a replacement for the split home volume (below) — they cover different
  layers and are meant to be used together.

## Phase 2: the split home volume

Agreed 2026-11-22 as worth building, after the manifest. Today an agent has one
disk and it mixes the system with the user's things, so every rebake costs a
login and a reinstall. Split it:

```
system disk  (from base.qcow2)   /usr /etc /var   ours, version-locked, rebuilt each bake
home disk    (own file)          /home/omarchy    yours, survives a rebake
```

- `/etc/fstab` mounts the home disk at `/home` before the user session and before
  the service starts.
- **A rebake stops costing a login**: new system disk, same home disk.
- **Backup is a file of only the user's things** and is version-agnostic, because
  it holds files rather than blocks.
- **Still lost on a rebake:** hand-installed packages and `/etc` edits — system
  side by definition, and the manifest is where they belong.

Work: a second `-drive` in `vm.ts`, a filesystem on that disk, the mount ordered
ahead of the session, `export`/`import` for the home image, and a migration for
existing agents (create the disk, copy `/home` in, repoint the mount).

Order: **do this first, while the guest holds nothing.** The migration is trivial
on a machine with no login and no files, and it shrinks the manifest's data tier,
because plugin source and workspace files would then survive with the home disk
instead of needing blobs. Waiting only makes the migration more expensive. The
system tier — packages, units, `/etc` — is unaffected either way.
