# CLI transition

The lifecycle and recipe operations described by the
[CLI reference](cli-reference.md) and [Using Fauxmarchy](using-fauxmarchy.md)
are integrated into `main`. The documentation adopts *environment manifest*
and *environment package* in place of recipe terminology, while retaining
`recipe`, `-r`, and `recipe.json` as the working CLI and file conventions.
The adopted filename `environment.json` and proposed `manifest` command
require a separate implementation revision that preserves compatibility
with existing packages. The table below records current behavior and
capabilities that remain deferred.

## Existing commands

The following table preserves the usable baseline while the CLI is revised.
The canonical checkout executable is `./fauxmarchy`; the installed
`fauxmarchy` command invokes the same CLI. `./open-computer` is a legacy
compatibility launcher. See `--help` on the actual executable for its
version's options.

| Revised interface | Compatibility or limitation |
| --- | --- |
| create NAME | Creates an unloaded instance; `--no-start` remains an older compatibility spelling |
| create NAME -l | Loads the new instance without opening a viewer |
| create NAME -o | Loads and opens the new instance |
| load NAME | `up NAME` remains a legacy alias and uses the saved graphics mode |
| open NAME | Reuses a running instance and honors its saved graphics mode; browser focus remains browser-dependent |
| unload NAME | `down NAME` remains a legacy alias |
| list, status, rename | Same names; status also reports saved graphics |
| delete NAME | Interactive verified preservation workflow; `destroy` remains explicit legacy behavior |
| harness NAME native | harness NAME omarchy |
| service restart NAME | restart NAME (restarts interface service only) |
| image build | build |
| image fetch/status/ssh/provision/compact/kill | base fetch/status/ssh/provision/compact/kill |
| image load/unload | base up/down |
| recipe export NAME PATH | `recipe init NAME PATH` remains a legacy first-export entry point; refresh asks for confirmation unless `-y` is supplied |
| create NAME -r PATH | Creates a strict new instance, temporarily loads it for install/verification, then unloads unless `-l` or `-o` was requested |
| recipe apply PATH NAME | Applies only to an existing instance owned by the matching recipe; it never creates or implicitly adopts a target |
| recipe check PATH [NAME] | `verify PATH [NAME]` remains a legacy compatibility form |
| recipe diff PATH NAME | `recipe diff --legacy NAME PATH` preserves the old order |
| recipe update PATH [-a or -A] | Reports source-aware updates as deferred; legacy two-argument update remains available |
| Internal state and legacy archives | Hidden explicit state/archive access remains; no state archive command appears in ordinary help |
| usage, resize, ssh, vnc, compact, provision, kill | Same names |

For example, the legacy compatibility workflow:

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

The source instance must be running for export. Recipe creation can
temporarily load a fresh target to install and verify it, then unload it unless
`-l` or `-o` was requested. Functional checking of an existing target can load
it to run guest-side checks; it never creates an instance.

## Scope and compatibility

The owner has settled the lifecycle, terminology, help organization, recipe
verbs, consent model, persistent graphics, interactive verified preservation,
private state within home and interactive verified preservation. This revision
implements those interface decisions while retaining the existing storage
layout, image guard and personal-instance boundaries. No automatic Git
modification, image rebuild or migration of existing personal instances is
included.

Do not remove existing functionality because a command disappears from
ordinary help. The old `recipe init`, `install`, `verify` and archive
operations need compatibility treatment. The original v1 recipe archive
and private state archive are different formats; preserve their ability
to be used explicitly. Do not silently reinterpret a v1 recipe archive
as a v2 operational directory.

There are two compatibility boundaries. Old bare `create NAME` loaded by
default; new bare `create NAME` does not. The old and new `recipe diff`
argument orders are reversed, and old `recipe update NAME FILE` applies a
recipe rather than discovering newer dependencies. The revised CLI keeps the
legacy create spelling and hidden archive commands. The old diff order is
accepted only with the explicit `--legacy` flag, because filesystem paths and
agent names can otherwise be ambiguous. The two-argument update form remains
available for v1 archive compatibility. It never guesses from an arbitrary
argument's path-like appearance.
Keep machine-readable fields and status values compatible with their
consumers, or provide a documented coordinated migration.

The guest still uses legacy service and state identifiers to remain compatible
with already provisioned images. See [identity and compatibility](identity.md)
for the rationale and canonical names. The reader-facing help, UI, manuals,
messages and examples use Fauxmarchy.

The companion `fauxmarchy-plugin` continues to use `list --json`, `open`,
`up`, `down`, `start` and `destroy`. Those legacy entry points remain
available; `up` and `down` delegate to the persistent load/unload behavior.
Plugin installation and expanded Omarchy plugin portability are outside this
revision.

## Matters to establish before release

The following are not reasons to postpone writing the manuals. They are
specific acceptance questions that the implementation must answer.

| Boundary | Required outcome / unresolved detail |
| --- | --- |
| Window focus | Repeated open reuses the instance-specific native Chromium app and asks Hyprland to focus its client when available; browser-tab focus remains browser-dependent. The CLI checks the configured registry path before launching. |
| Loading for recipe work | Export and diff require a reachable running instance. Create-from-recipe temporarily loads a fresh target and unloads it unless requested otherwise. Apply/check require an existing target; apply loads a stopped target before confirmation so its actual changes can be shown, and leaves it loaded for application and functional verification. Neither creates an instance. If comparison is unavailable, apply refuses to continue. |
| Functional checks | Checks can execute arbitrary declared commands. Conformity inspection does not apply a recipe, but functional execution is not a sandbox for arbitrary commands. Preserve standalone checks and their timeouts; distinguish integrity from actual functionality. |
| Fresh creation and attached home | The no-confirmation rule is for fresh instances, not changes to an attached existing home. Resolve or reject unsupported combinations of -r and --home/--home-ref rather than mutating existing private state silently. |
| Applying to existing instances | Current v2 implementation checks recipe identity; unrelated or unowned instances are rejected. Safe adoption of an already-created baseline-only instance, if desired, needs its own demonstrated policy. |
| Deletion | Implemented: choices and destinations are resolved before the final confirmation; requested recipe/home preservation is verified; unknown state or verification failure retains the original; external homes are left in place; legacy destroy is retained. |
| Graphics | Implemented: the selected mode is persisted; create/load accept `-g`; repeated same-mode load is a no-op; a different mode on a loaded instance fails without restart or saved-setting mutation; open, resize and install honor the saved mode. A legacy instance with no recorded mode must be unloaded and loaded with an explicit mode. `none` suppresses QEMU's physical display but the host HTTP viewer can still be opened; `vnc` exposes the VNC endpoint. |
| Shared image | Support multiple prepared Omarchy versions concurrently, each overlay bound to its exact immutable prepared image. Record recipe developed-on version; permit user-directed alternative versions, use native resolution and actual checks, no compatibility matrix. Version selector, image identity layout and migration remain to establish. Preserve existing guard until replaced by the new invariant. |
| Home and state | Archive a standalone home.qcow2 with SHA256SUMS; verify stable source and copy and image integrity. Preserve the home-local journal, keep legacy state archive access, and establish recorded system reconstruction without a third user artifact. Host registry preferences and older unsplit homes require deliberate restoration treatment. |
| Secrets | Preserve existing exclusions during interface migration. Familiar secret warnings and explicit human overrides are a proposal; no blanket override, new credential platform or claim that a checksum provides confidentiality. |
| Plugin support | The companion `fauxmarchy-plugin` is compatible through `list --json`, `open`, `up`/`down`, `start` and `destroy`; those aliases remain covered. Expanded plugin portability and recipe reconstruction of plugin settings remain deferred. |
| Updates | Source-aware discovery, package/commit version resolution, dependency-consistent plans, and safe recipe rewrites are new capabilities. Use native resolver mechanisms where available; do not invent missing metadata or permit unsupported partial Arch upgrades. Decide exact supported source coverage and targeted-selection syntax based on evidence. |
| Update results | Dry run makes no recipe/instance changes; -a accepts whole dependency groups individually; -A accepts the entire compatible plan. No redundant -y or second prompt. All declined, nothing available, partial acceptance, conflicts and errors have distinct truthful outcomes. |
| Project integration | Document reviewed recipe directories and private storage exclusions. Current defaults are checkout-relative and environment-overridable. Moving storage or creating project-specific runtime directories is a separate architectural change; no automatic edits to a consuming repo's .gitignore. |
| Offline help | Implemented with embedded root and detailed topic help plus Commander command-specific help. The manuals and compatibility table above are the supported syntax; deferred capabilities are called out explicitly. |

## Proof and sequencing

The lifecycle and existing recipe-operation vocabulary, compatibility,
persistent graphics, offline help, and the consent and verification
boundaries for deletion and existing recipe mutations are implemented here.
Legacy recovery and state access remain usable. The remaining work below is
deferred capability development, not a reason to reinterpret these commands.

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
