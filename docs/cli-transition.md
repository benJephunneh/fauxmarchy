# CLI transition

This branch is a documentation-led revision. [CLI reference](cli-reference.md)
defines the intended user interface; [Using Fauxmarchy](using-fauxmarchy.md)
shows why and how to use it. Neither is proof that the proposed commands
already work. The implementation baseline is main at
`9bbcc5a54f00e55b731515b6028e3c048d373796`.

## Existing commands

The following table preserves the usable baseline while the CLI is revised.
The checkout executable is `./open-computer`; an installed `fauxmarchy`
wrapper may invoke the same binary. See `--help` on the actual executable
for its version's options.

| Intended interface | Existing equivalent or limitation |
| --- | --- |
| create NAME | create NAME --no-start |
| create NAME -l | create NAME |
| create NAME -o | start NAME (also accepts an existing name; not equivalent to create's strict new-name contract) |
| load NAME | up NAME |
| open NAME | open NAME (focus/reuse not guaranteed) |
| unload NAME | down NAME |
| list, status, rename | Same names |
| delete NAME | destroy NAME; legacy --keep-home FILE and --force; interactive preservation and verified directory export are new |
| harness NAME native | harness NAME omarchy |
| service restart NAME | restart NAME (restarts interface service only) |
| image build | build |
| image fetch/status/ssh/provision/compact/kill | base fetch/status/ssh/provision/compact/kill |
| image load/unload | base up/down |
| recipe export NAME PATH | recipe init NAME PATH for first export; recipe export NAME PATH for refresh |
| create NAME -r PATH | install PATH NAME (currently may also update an existing instance, and leaves it running) |
| recipe apply PATH NAME | install PATH NAME (currently can create a missing instance; revised apply must not) |
| recipe check PATH [NAME] | verify PATH [NAME]; recipe verify PATH for local archive integrity |
| recipe diff PATH NAME | recipe diff NAME PATH |
| recipe update PATH [-a or -A] | New functionality, not the legacy recipe update NAME FILE |
| Internal state and legacy archives | Existing state export/check/import; no canonical state archive command |
| usage, resize, ssh, vnc, compact, provision, kill | Same names |

For example, today:

```bash
./open-computer build
./open-computer create dev --no-start
./open-computer open dev
./open-computer down dev
```

For a currently supported recipe-directory workflow:

```bash
fauxmarchy recipe init dev ./recipes/developer
fauxmarchy verify ./recipes/developer
fauxmarchy install ./recipes/developer reviewer
fauxmarchy verify ./recipes/developer reviewer
```

The source instance must be running for export. The installation and
functional verification commands can load a target and synchronize
the guest-side state tool. Do not describe them as free of all side effects.

## Scope and compatibility

The owner has settled the lifecycle, terminology, help organization, recipe
verbs, consent model, persistent graphics, interactive verified preservation,
private state within home, multi-version image coexistence and planned update
interaction. The detailed manuals
are authored here so implementation can follow a consistent interface.
No new storage layout, automatic Git modification, image rebuild or
migration of existing personal instances is authorized by the docs alone.

Do not remove existing functionality because a command disappears from
ordinary help. The old `recipe init`, `install`, `verify` and archive
operations need compatibility treatment. The original v1 recipe archive
and private state archive are different formats; preserve their ability
to be used explicitly. Do not silently reinterpret a v1 recipe archive
as a v2 operational directory.

There are two ambiguous compatibility boundaries. Old bare `create NAME`
loads by default; new bare `create NAME` must not. The old and new
`recipe diff` argument orders are reversed, and old `recipe update NAME
FILE` applies a recipe rather than discovering newer dependencies. Do
not guess from whether an argument resembles a path. A viable approach is
to retain an explicitly legacy entrypoint/mode for old invocations and
migrate scripts and plugin calls to the canonical interface. The exact
entrypoint and versioning strategy remain implementation decisions.
Keep machine-readable fields and status values compatible with their
consumers, or provide a documented coordinated migration.

The source still calls the underlying service and state utility
`open-computer` and `oc-state`. Internal identifiers, service names,
archive paths and historical documents need not be mechanically renamed.
The reader-facing help, UI, manuals, messages and examples must agree.

## Matters to establish before release

The following are not reasons to postpone writing the manuals. They are
specific acceptance questions that the implementation must answer.

| Boundary | Required outcome / unresolved detail |
| --- | --- |
| Window focus | Repeated open focuses the same instance's window. Browser mode may have limitations; don't claim more than verified. Check actual instance identity and registry paths. |
| Loading for recipe work | Existing export/diff require a reachable instance; functional verify currently loads and synchronizes its tool. Set and document the exact precondition or temporary-load policy for export/apply/check/diff. No silent creation, no unapproved mutation before confirmation, no disruption of a running instance on a declined operation. |
| Functional checks | Checks can execute arbitrary declared commands. Conformity inspection does not apply a recipe, but functional execution is not a sandbox for arbitrary commands. Preserve standalone checks and their timeouts; distinguish integrity from actual functionality. |
| Fresh creation and attached home | The no-confirmation rule is for fresh instances, not changes to an attached existing home. Resolve or reject unsupported combinations of -r and --home/--home-ref rather than mutating existing private state silently. |
| Applying to existing instances | Current v2 implementation checks recipe identity; unrelated or unowned instances are rejected. Safe adoption of an already-created baseline-only instance, if desired, needs its own demonstrated policy. |
| Deletion | Bare delete offers recipe export and home preservation, then final confirmation before interruption. Verify requested exports before removal, preserve the original on failure, retain external homes and never overwrite unrelated destinations. Legacy destroy terminates before checking home disposition; cover the regression. |
| Graphics | Persist the selected mode; create/load accept -g; repeated same-mode load is a no-op; a different mode on a loaded instance fails without restart or saved-setting mutation. Open honors saved mode. Establish what the viewer can present under none/vnc. |
| Shared image | Support multiple prepared Omarchy versions concurrently, each overlay bound to its exact immutable prepared image. Record recipe developed-on version; permit user-directed alternative versions, use native resolution and actual checks, no compatibility matrix. Version selector, image identity layout and migration remain to establish. Preserve existing guard until replaced by the new invariant. |
| Home and state | Archive a standalone home.qcow2 with SHA256SUMS; verify stable source and copy and image integrity. Preserve the home-local journal, keep legacy state archive access, and establish recorded system reconstruction without a third user artifact. Host registry preferences and older unsplit homes require deliberate restoration treatment. |
| Secrets | Preserve existing exclusions during interface migration. Familiar secret warnings and explicit human overrides are a proposal; no blanket override, new credential platform or claim that a checksum provides confidentiality. |
| Plugin support | Discover the actual Omarchy plugin installation/registry and update mechanisms. Record selected plugin identity, source, revision, enabled state and shareable settings; reconstruct in another instance and prove behavior. Exclude private settings and credentials. |
| Updates | Source-aware discovery, package/commit version resolution, dependency-consistent plans, and safe recipe rewrites are new capabilities. Use native resolver mechanisms where available; do not invent missing metadata or permit unsupported partial Arch upgrades. Decide exact supported source coverage and targeted-selection syntax based on evidence. |
| Update results | Dry run makes no recipe/instance changes; -a accepts whole dependency groups individually; -A accepts the entire compatible plan. No redundant -y or second prompt. All declined, nothing available, partial acceptance, conflicts and errors have distinct truthful outcomes. |
| Project integration | Document reviewed recipe directories and private storage exclusions. Current defaults are checkout-relative and environment-overridable. Moving storage or creating project-specific runtime directories is a separate architectural change; no automatic edits to a consuming repo's .gitignore. |
| Offline help | Deliver the authored content with the CLI. Generate or otherwise share command definitions with concise help to avoid a second drifting option list. Ensure command-specific manuals match supported syntax, including advanced switches and nested commands. |

## Proof and sequencing

First implement the lifecycle and existing recipe-operation vocabulary,
compatibility, persistence of graphics settings, help, and the consent and
verification boundaries for deletion and existing recipe mutations. Keep
legacy recovery and state access usable. Verified home preservation may
be implemented as a subsequent bounded change if needed, but do not present
the new delete workflow as working until it is established.

Next implement coexisting versioned images and recipe source-version
metadata, then home restoration of recorded state and source-aware plugin
and dependency workflows. These are new capabilities, not command renames.
The familiar secret-warning/override proposal must not weaken existing
validation before its exact authorization and security behavior is settled.
Physical-workstation image capture and native provisioning are outside this
revision. The manuals must be reconciled against the implemented CLI before
publishing them as released documentation.

Test creation without loading, the -l/-o and -r combinations, existing-name
refusals, repeated load/open/unload, closing a window without unloading,
existing-instance apply versus fresh creation, read-only recipe inspection,
declined and unattended mutations, and the exact update output rules.
Exercise legacy callers and the companion plugin against the installed
CLI. Preserve the existing tested recipe ownership, selected capability
boundaries, scoped package reconciliation and personal-state protections.

The current [Development](../DEVELOPMENT.md),
[Agent onboarding](agent-onboarding.md) and [state design](design/state.md)
contain technical detail and legacy executable examples. Their operational
examples must be reconciled when the CLI actually changes; the historical
design record should not be rewritten to imply those changes already happened.
