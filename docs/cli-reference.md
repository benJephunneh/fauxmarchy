# Fauxmarchy command reference

> **Interface specification, not a release notice.** This is the help and
> manual text for the intended CLI. The current CLI has not been converted.
> See [CLI transition](cli-transition.md) for the existing commands, remaining
> decisions and implementation boundary. Source-aware dependency updates and
> plugin recipes require new functionality.

Fauxmarchy gives an agent its own computer. The commands below operate on
those computers and the capabilities you choose to share.

## Command overview

```text
Fauxmarchy — A computer for your agent.

Usage: fauxmarchy <command> [arguments] [options]

Create and use instances
   create, -c    Create a new instance
   load, -l      Load an existing instance
   open, -o      Open an instance's desktop
   unload, -u    Unload an instance

Inspect and manage instances
   list          List instances
   status, -s    Inspect an instance
   rename        Rename an instance
   delete        Delete an instance

Develop and share capabilities
   recipe        Export, apply, check, compare and update recipes
   state         Manage private instance state

Configure and maintain instances
   harness       Inspect or select an agent harness
   usage         Inspect storage usage
   resize        Increase home volume capacity
   ssh           Access an instance's terminal
   service       Manage internal services

Manage images
   image         Image management

Advanced operations
   compact       Reclaim instance disk space
   provision     Reapply instance provisioning
   vnc           Show an instance's VNC endpoint
   kill          Force-stop an instance

General
   help, -h      Display help
   --version     Display version
   --json        Request machine-readable output where supported

Use 'fauxmarchy <command> --help' for syntax.
Use 'fauxmarchy help <command>' for detailed guidance.
```

Aliases are conveniences for common operations, not a second vocabulary.
`fauxmarchy -c dev -o` means the same as `fauxmarchy create dev -o`.
Options after a command belong to that command. Destructive commands have
no single-letter shortcuts.

The detailed help is intended to ship with Fauxmarchy and work offline.
`fauxmarchy help recipe update` opens the update explanation; 
`fauxmarchy recipe update --help` shows its syntax. These are different
levels of detail, not different operations.

## Terms

An **instance** is an independently managed computer. An **agent** is the
AI operating it through an agent **harness**. A **session** is a conversation
or working session. The **host** is the computer running Fauxmarchy.
An **image** supplies the operating system for new instances. A **recipe**
describes selected capabilities that another instance can acquire.

Creating an instance gives it persistent storage. Loading it runs the
computer. Opening it presents the desktop. Unloading it shuts it down
without deleting its data. Closing a window does not unload the instance.

## create

```text
Create a new instance.

Usage: fauxmarchy create <name> [options]
Alias: fauxmarchy -c <name> [options]

Options:
   -l, --load          Load after creation
   -o, --open          Load and open after creation
   -r, --recipe PATH   Create from a recipe
   --harness NAME      Select the agent harness
   --graphics MODE     gl, vnc or none
   --dev               Mount development services
   --home PATH         Copy an existing home volume
   --home-ref PATH     Attach an existing home volume
   -h, --help          Display command help
```

```bash
fauxmarchy create dev
fauxmarchy create tester -l
fauxmarchy create reviewer -r ./recipes/reviewer -o
```

A name must be new. Creation does not overwrite an existing instance.
Without `-l` or `-o`, the new instance remains unloaded. Opening implies
loading; do not require both switches. A recipe may require temporary
execution to install and check its capabilities. Leave the instance unloaded
when that work finishes unless loading or opening was requested.

Creating a fresh instance from a reviewed recipe requires no confirmation.
It does not change the source recipe or another instance. Read recipes from
others as you would setup scripts: they can install software and run commands.
A recipe does not supply another person's login.

Codex is the current default harness; see [harness](#harness). The normal
desktop uses `gl` and requires a suitable render node; `vnc` and `none`
are alternatives for work that does not depend on that desktop path.
`--dev` is for Fauxmarchy development, not a requirement for developing
other software. `--home` copies a home volume; `--home-ref` attaches one
in place. An attached volume is not a fresh private environment. Combining
a recipe with an existing home volume needs an explicit compatibility policy
before it can be supported; see the transition guide.

## load

```text
fauxmarchy load <name> [--graphics MODE] [--dev]
fauxmarchy -l <name>
```

Load an existing instance without opening its desktop. Loading a running
instance is a no-op. An unknown name is an error. Do not imply an agent has
completed work merely because its computer is running.

## open

```text
fauxmarchy open <name> [--browser]
fauxmarchy -o <name>
```

Present an existing instance's desktop, loading it if necessary. Opening
an already open Fauxmarchy window should focus it rather than create
another. Browser-tab focus depends on the browser's capabilities.
`--browser` uses the default browser. An unknown name is an error.
Closing the viewer leaves the instance running.

## unload

```text
fauxmarchy unload <name>
fauxmarchy -u <name>
```

Shut down an existing instance gracefully and preserve its data. If already
unloaded, do nothing. Report an unresolved shutdown rather than claiming
success. Use `kill` only when graceful shutdown cannot be used.

## list and status

```text
fauxmarchy list [--usage]
fauxmarchy status <name>
fauxmarchy -s <name>
```

List known instances or inspect one. Report observed lifecycle state
(including unresolved state), the configured harness and available access
information where established. A running instance need not have an active
agent session. `--usage` requests additional storage information and may
take longer; listing alone should not depend on a working agent.

## rename

```text
fauxmarchy rename <name> <new-name>
```

Rename an unloaded instance. Its home volume, internal hostname, login
and configuration remain its own. The new name must not already exist.
Do not rename a running instance or one whose state is unresolved.

## delete

```text
fauxmarchy delete <name> [--keep-home PATH | --force]
```

Delete the instance. When it owns a home volume, explicitly choose whether
to retain it at a specified unused path or delete it with `--force`.
The home contains personal files, logins and plugin state. A separately
attached home volume must remain in place. Never overwrite another volume
or terminate a running instance merely to discover that the required
storage choice was absent. Unload first if the computer is in use.
`--force` is not a waiver of disk-identity or safety checks.

## recipe

```text
fauxmarchy recipe --help

Export and apply shareable capabilities
   export    Create or revise a recipe from an instance
   apply     Apply a recipe to an existing instance
   check     Check a recipe or its conformity to an instance
   diff      Compare a recipe with an instance
   update    Check for newer dependency versions
```

A recipe is not a machine backup. It includes deliberately selected
software, skills, configuration, integrations, artifacts and checks.
The planned plugin extension includes selected Omarchy plugins, their
origins, revisions, enabled state and shareable settings. Credentials,
private conversations and unrelated home files are not capabilities to share.

Use a directory containing the recipe manifest and selected files. Review
it before sharing it in Git. Instance disks, SSH keys and private archives
do not belong in that directory.

### recipe export

```text
fauxmarchy recipe export <instance> <path> [-y, --yes]
```

Create a recipe or revise the matching recipe at the destination. Select
the capabilities to share inside the instance first. Export to a new
destination without a confirmation. If changing an existing recipe,
describe the changes and ask `Proceed? [y/N]` before writing. `-y` waives
that prompt. Refuse an unrelated recipe or an unsafe destination even
with `-y`. Preserve the stable recipe identity and unmodified selected
capabilities. Do not overwrite unrelated files.

```bash
fauxmarchy recipe export dev ./recipes/developer
fauxmarchy recipe check ./recipes/developer
```

### recipe apply

```text
fauxmarchy recipe apply <path> <instance> [-y, --yes]
```

Apply a recipe to an existing compatible instance, not a new one.
Use `create -r` to create a new instance from a recipe.

Present the proposed changes and ask `Proceed? [y/N]` before changing
existing work. `-y` waives this prompt, not validation or ownership checks.
An existing instance must belong to the matching recipe identity unless
a separately established safe adoption policy permits otherwise.
Declining leaves existing work unchanged. Do not remove independently
developed capabilities merely because the upstream recipe omits them.

```bash
fauxmarchy recipe apply ./recipes/developer dev
```

A package or check may fail. Report the actual outcome and any changes
that remain; do not promise rollback of arbitrary package-manager or
external effects.

### recipe check

```text
fauxmarchy recipe check <path> [instance]
```

Without an instance, check the recipe's structure and artifact integrity.
With an instance, also check installed capabilities and the recipe's
declared verification. It never creates an instance or applies a recipe.
Functional checks can execute commands: read those commands before
running a recipe from someone else. A passing check establishes what the
checks cover, not that the instance can perform every intended task.

```bash
fauxmarchy recipe check ./recipes/developer
fauxmarchy recipe check ./recipes/developer dev
```

### recipe diff

```text
fauxmarchy recipe diff <path> <instance>
```

Report differences between the recipe and the existing instance's selected
capabilities. Do not apply changes. Comparing conformity does not require
searching package registries for newer versions; use `recipe update` for
that. Distinguish a missing capability, a changed version, a changed
selected file and an unavailable observation.

### recipe update

> Planned source-aware update operation. This is not the old
> `recipe update <instance> <file>` command, which applies an existing recipe.

```text
fauxmarchy recipe update <path> [-a | -A]

   -a, --apply       Accept proposed updates individually
   -A, --apply-all   Accept the whole compatible update plan
```

Without either switch, report available updates and change nothing.
Consult each dependency's originating source, including the Arch
repositories, AUR, npm registry, Flatpak remote and plugin or Git repository
where supported. Distinguish recorded versions from available versions.
A branch, release and pinned revision are different update policies.
Report unknown or unsupported sources as such; do not report them as
up to date.

`-a` asks once for each dependency-consistent group. Include dependency
changes in that group's description; omit a dependency section when none
change. Resolve shared requirements before committing accepted groups.
Declining a group declines all of its required changes. Do not propose
unsupported partial Arch system upgrades.

```text
$ fauxmarchy recipe update ./developer -a

example-plugin: 0.2.3 -> 0.3.0
   dependency-a: 1.4 -> 1.6
   dependency-b: new

Apply? [y/N] y

typescript: 5.8.2 -> 5.9.3

Apply? [y/N]

Recipe updated: 1 accepted, 1 declined.
```

Illustrative versions and dependencies. Enter accepts the capitalized
default (No). No second confirmation. `-A` accepts the entire compatible
plan without asking. It does not override unresolved conflicts, source
restrictions or validation. `-a` and `-A` are mutually exclusive.
There is no `-y` option for update.

If every proposed group is declined:

```text
Update cancelled. No changes made.
```

If all sources are checked and no updates are available:

```text
Recipe is up to date.
```

Report skipped or unresolved sources and failures explicitly. Do not claim
a successful change when nothing changed. Updating a recipe does not
install software into any instance or onto the host. Review and test the
new recipe, then use `recipe apply` deliberately. Source resolution,
dependency grouping and plugin support require implementation before
this help can describe a released command.

## state

```text
fauxmarchy state export <instance> > private.state.tar.zst
fauxmarchy state check <instance>
fauxmarchy state import <instance> < private.state.tar.zst
```

State archives are private operational records and referenced blobs, not
shareable recipes or complete home-volume backups. State commands require
a reachable loaded instance. Import is limited to a fresh or baseline-only
target. Keep archives out of shared Git repositories. Binary export uses
stdout; do not mix human messages or JSON into it.

## harness

```text
fauxmarchy harness <instance> [codex | hermes | pi | native] [--restart]
```

Inspect or select the harness used by an instance.

| Value | Meaning |
| --- | --- |
| codex | Codex |
| hermes | Hermes |
| pi | Pi |
| native | Omarchy native: use the default agent configured within the instance through Omarchy's own launcher |

Omarchy native is not a separate harness. It uses the instance's
configured default, not the host's. Its text-based launcher has less
structured observation and control than the direct adapters.
`omarchy` remains a compatibility value for existing configurations.

Selecting a harness does not authenticate it. For a running instance,
`--restart` restarts its interface service so the change takes effect;
that can interrupt active sessions. Otherwise report a pending change
when a service restart is required. The option's service scope must
remain clear.

## usage, resize and ssh

```text
fauxmarchy usage <instance>
fauxmarchy resize <instance> <size>
fauxmarchy ssh <instance> [command...]
```

Inspect home volume capacity and usage, increase its size (for example
`+4G` or `24G`), or access its shell. Shrinking is not supported.
Inspect the current state and requirements before resizing. SSH executes
on the instance, not on the host. It does not require another model.
Do not treat a failed SSH command as success.

## service

```text
fauxmarchy service restart <instance>
```

Restart the Fauxmarchy interface service within a loaded instance, not
the whole computer. It may interrupt sessions. This is the intended
replacement for the ambiguous legacy top-level `restart` command.

## image

```text
fauxmarchy image --help

   build       Prepare the shared instance image
   status      Inspect image state and provenance
   fetch       Fetch the pinned Omarchy image and kernel
   load        Load the image for maintenance
   unload      Unload the image
   provision   Provision the loaded image
   ssh         Access the loaded image
   compact     Reclaim image disk space
   kill        Force-stop image maintenance
```

The downloaded Omarchy image is the source. The provisioned Fauxmarchy
image is the shared system from which new instances are created. The
current implementation prepares it in place; do not mistake these roles
for two independently retained disk files.

```text
fauxmarchy image build
fauxmarchy image status
fauxmarchy image fetch [--force] [--manifest PATH_OR_URL | --latest]
fauxmarchy image load [--graphics MODE]
fauxmarchy image unload
fauxmarchy image provision
fauxmarchy image ssh [command...]
fauxmarchy image compact
fauxmarchy image kill
```

`build` bundles the services and provisions the shared image, fetching
the pinned source if absent. Do not rebuild an image to create another
instance. `fetch` normally uses the pinned manifest; `--latest` deliberately
follows the channel and `--manifest` selects another manifest. These are
shared-image operations, not per-instance updates. Review source and
provenance before replacing an image.

Image maintenance requires all dependent instances unloaded and their
state established. Replacing the shared backing image can invalidate
existing overlays even when they are unloaded. Preserve home volumes
and use the documented reconstruction procedure rather than silently
changing the image underneath them. `load`, `provision` and `ssh` are
advanced image-maintenance operations. See [Development](../DEVELOPMENT.md)
for the underlying architecture and current recovery procedure.

## Advanced operations

```text
fauxmarchy compact <instance>
fauxmarchy provision <instance>
fauxmarchy vnc <instance>
fauxmarchy kill <instance>
```

Compact reclaims space in the system overlay; it does not shrink home
capacity. Provision reapplies the system setup to a loaded instance and
can change its software. VNC displays the access endpoint. Kill forces
termination without a graceful shutdown, risking loss of unwritten work.
It is not an alias for unload.

## Output and automation

Use human-readable messages by default. Where `--json` is supported,
preserve existing machine-readable consumers and distinguish successful,
declined, unchanged, failed and unresolved results. Do not print prompts
into JSON or binary streams. A mutating command that requires a confirmation
must not infer consent when input is absent; use `--yes` where applicable.
Selective update requires interactive input; collective update uses `-A`.
Help and inspection must not create or modify instances just to render a
description. Unsupported combinations should fail explicitly.

Keep words that change the user's understanding. Omit confirmations of
confirmation, claims about nonexistent dependencies, and success messages
that describe only attempted work.
