export const OVERVIEW = `Fauxmarchy — A computer for your agent.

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
Use 'fauxmarchy help <command>' for detailed guidance.`;

const DETAILS: Record<string, string> = {
  create: `Create a new instance.

Usage: fauxmarchy create <name> [options]
Alias: fauxmarchy -c <name> [options]

  -l, --load          Load after creation
  -o, --open          Load and open after creation
  -r, --recipe PATH   Create from a recipe directory
  --harness NAME      Select the agent harness
  -g, --graphics MODE gl, vnc or none
  --dev               Mount development services
  --home PATH         Copy an existing home volume
  --home-ref PATH     Attach an existing home volume

Bare creation is persistent but unloaded. Opening implies loading. A fresh
recipe creation is allowed without confirmation; it does not overwrite an
existing name or supply another person's login. Graphics selection persists
with the instance.`,
  load: `Load an existing instance.

Usage: fauxmarchy load <name> [-g, --graphics MODE] [--dev]

Without -g, the saved graphics mode is used. Loading a running instance in the
same mode is a no-op. A different mode on a loaded instance fails without
changing the active or saved setting; unload it first.`,
  open: `Open an existing instance's desktop.

Usage: fauxmarchy open <name> [--browser]

Opening loads a stopped instance using its saved graphics mode. It never
silently restarts a running instance or changes that mode. Closing the viewer
does not unload the instance.`,
  unload: `Unload an existing instance.

Usage: fauxmarchy unload <name>

Gracefully shut down the instance while preserving its system disk, home
volume, authentication and private state. An unresolved shutdown is reported;
use kill only when graceful shutdown cannot be used.`,
  delete: `Delete an instance with verified preservation.

Usage: fauxmarchy delete <name> [--export-recipe PATH] [--keep-home PATH]

The command asks about recipe export and home preservation, then requires a
final confirmation. Requested exports are verified before interruption and a
requested home copy is checked with SHA-256 and qemu-img before removal.
Failures retain the original instance. Legacy destroy remains available for
explicit compatibility.`,
  list: `List instances without starting them.

Usage: fauxmarchy list [--usage] [--json]

The registry is authoritative for names and ports; lifecycle state is verified
against the QEMU identity. A legacy instance without a saved graphics mode is
reported as unspecified, not assumed to be live in gl.`,
  status: `Inspect one instance.

Usage: fauxmarchy status <name> [--json]

Reports running, stopped or unresolved state. An unresolved PID or disk owner
is never treated as safe to unload, delete or compact.`,
  harness: `Inspect or select an instance harness.

Usage: fauxmarchy harness <name> [native|pi|hermes|codex] [--restart]

native is the public name for the Omarchy-native harness; omarchy remains a
compatibility value in existing records and guest configuration. A running
instance needs --restart before the guest service uses a changed harness.`,
  usage: `Inspect home volume usage.

Usage: fauxmarchy usage <name>

The guest must be reachable for used-space information. Capacity can still be
reported from the host image when the guest is unloaded.`,
  resize: `Grow an instance home volume.

Usage: fauxmarchy resize <name> <+GiB|GiB>

Growth may load a stopped instance using its saved graphics mode. Shrinking is
not supported.`,
  ssh: `Run a command in an instance.

Usage: fauxmarchy ssh <name> [command...]

With --json, command output is returned in the single JSON result. Without a
command, an interactive SSH session is opened.`,
  service: `Manage the interface service inside a loaded instance.

Usage: fauxmarchy service restart <name>

This restarts the guest service, not QEMU and not the host. It may interrupt an
active session.`,
  image: `Manage the shared Omarchy image.

Usage: fauxmarchy image <fetch|status|load|unload|build|provision|compact|kill>

Image maintenance is separate from instance lifecycle and may require all
dependent instances to be unloaded. Do not use it to create a new agent.`,
  recipe: `Export and apply shareable capabilities.

  export INSTANCE PATH [-y, --yes]
  apply PATH INSTANCE [-y, --yes]
  check PATH [INSTANCE]
  diff PATH INSTANCE
  update PATH [-a | -A]

Recipes contain selected capabilities, not private journals, credentials,
conversations or home archives. Check validates structure and hashes; checking
an instance additionally runs declared functional verification and never
creates an instance.`,
  'recipe update': `Check for newer recipe dependency versions.

Usage: fauxmarchy recipe update <path> [-a | -A]

Source-aware dependency discovery and update application are deferred in this
revision. The command reports that limitation and changes neither the recipe
nor an instance. The legacy two-argument recipe update remains available for
v1 archive compatibility.`,
  'recipe export': `Create or revise a recipe directory.

Usage: fauxmarchy recipe export <instance> <path> [-y, --yes]

New destinations are written without a prompt. Revising an existing recipe
prints the selected dependencies, files and checks before confirmation; -y
bypasses only that prompt. Stable identity and selected capabilities are
preserved, and unrelated destinations are refused.`,
  'recipe apply': `Apply a reviewed recipe to an existing owned instance.

Usage: fauxmarchy recipe apply <path> <instance> [-y, --yes]

The target must already exist and belong to the recipe. The command never
creates an instance or implicitly adopts an unrelated one. It prints the
manifest's proposed changes before asking, while validation and functional
checks remain active.`,
  'recipe check': `Check a recipe without creating or changing an instance.

Usage: fauxmarchy recipe check <path> [instance]

Without an instance this checks structure, hashes and credential boundaries.
With an instance it also checks installed files, resolved dependencies and
declared functional verification.`,
  'recipe diff': `Compare an operational recipe with an existing instance.

Usage: fauxmarchy recipe diff <path> <instance>
Legacy order is available only as: fauxmarchy recipe diff --legacy <instance> <path>.
The command never guesses argument order from filesystem state.`,
};

export function detailedHelp(topics: string[]): string {
  const topic = topics.join(' ').trim().toLowerCase();
  return DETAILS[topic] || DETAILS[topics[0]?.toLowerCase()] || `${OVERVIEW}\n\nNo detailed help is available for '${topic}'.`;
}
