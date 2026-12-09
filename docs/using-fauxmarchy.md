# Using Fauxmarchy

> This guide describes the revised CLI. Legacy aliases remain available for
> existing scripts and the companion plugin; see [CLI transition](cli-transition.md)
> for deferred capabilities.

You do not need another assistant just because you have another task. You may
need another **computer** because the work requires another environment.

Fauxmarchy is useful when an agent's work involves changing the machine it
works on: installing a package, exercising an application, running a browser,
configuring a desktop or testing an unfamiliar integration. You can also
develop a long-lived agent for a particular job and preserve the useful
parts of its environment for someone else.

This guide assumes you have followed the [installation instructions](../README.md)
and have a provisioned base image. The commands use the installed
`fauxmarchy` wrapper. If it is absent, use `./open-computer` from the checkout.
The revised CLI uses `--help` for syntax and `help <command>` for practical
explanations. See the [CLI reference](cli-reference.md).

## 1. Develop Omarchy without developing on your own desktop

Suppose you want to change a configuration, improve a plugin, or fix a
desktop integration. The question is not merely whether the code compiles.
Does the change actually work when an Omarchy user tries it? Does a separate
installation behave the same way?

Create two instances from the existing base:

```bash
fauxmarchy create omarchy-dev -o
fauxmarchy create omarchy-test -o
fauxmarchy list
```

Give the first agent your development task. Have it obtain the relevant source
checkout **inside its instance**, make the change on a task branch and exercise
the result. Give the second agent the exact candidate revision and a
description of the behavior you expect, not just the first agent's conclusion.

For example, if you are changing how a desktop plugin handles configuration
reloads, ask the developer to implement the change and demonstrate it. Ask the
tester independently to reproduce the original failure, install the candidate
into its own instance, and check the original failure and neighboring behaviors.

A task for the testing agent might be:

> Use a clean checkout of the candidate revision I provide. Reproduce the
> original configuration-reload failure before applying it. Apply the change
> and test reload, restart and repeated use. Record the Omarchy version, exact
> revision, commands and observed results. Distinguish what you actually tested
> from what you inferred. Do not change the candidate to make the test pass.

You can inspect either machine at any point:

```bash
fauxmarchy open omarchy-dev
fauxmarchy open omarchy-test
fauxmarchy ssh omarchy-test 'uname -a; cat /etc/os-release'
```

The two instances give the developer and tester independent machine state. They
do not automatically provide independent judgment: assign the tester its own
task and evidence requirements. There is no need to run another AI model for
ordinary shell checks; a host-side script or agent can use SSH directly.

**Choose the right test boundary.** Both instances use the same pinned base image
and Fauxmarchy's instance-specific provisioning. That is useful for controlled
comparisons but is not equivalent to two pristine stock Omarchy installs.
Use a stock installation or physical test machine for behavior that depends
on stock desktop configuration, particular GPUs, suspend/resume, firmware,
bootloaders or installation media. To test a different Omarchy base release,
the planned multi-version interface will let you select a different prepared
image for a new instance. The current single-image implementation cannot do
this concurrently; see [CLI transition](cli-transition.md).

## 2. Reproduce an issue rather than describing it

A bug report often contains an important sentence: "It only happens on my
machine." A fresh instance is a useful place to start reconstructing the
conditions behind that sentence.

1. Create an instance dedicated to the report.
2. Establish the pinned Omarchy version and the software/configuration needed
   to reproduce the issue. Keep the reproduction data synthetic where possible.
3. Ask the agent to find the smallest sequence that demonstrates the failure.
4. Preserve the exact revision, relevant settings and a check that can
   distinguish failure from success.
5. Give a second instance the same selected setup and test the proposed fix.

Where the reproduction uses supported packages and selected home files, a
Fauxmarchy recipe can carry the fixture, required tools and checks to another
maintainer. Keep any remaining manual prerequisites in the report. Do not
claim reproducibility until another instance has demonstrated it.

A useful reproduction is a working environment and a test, not merely a
transcript of an agent investigating the problem.

## 3. Develop a specialist instead of repeatedly starting over

Suppose you maintain several shell-heavy projects. You want a reviewer that
can inspect changes, use the necessary linters and execute the appropriate
regressions. Give it a dedicated workstation.

```bash
fauxmarchy create shell-reviewer -o
```

Install the tools in the instance, not on your host. Have the agent develop and
refine a review procedure, use it against real examples and preserve the
parts that prove useful. Unload the instance when you are finished; load it again
when you need it:

```bash
fauxmarchy unload shell-reviewer
fauxmarchy load shell-reviewer
```

The instance retains its system disk and home volume automatically. The home
volume keeps working files, configuration, authentication and the private
state journal. A new conversation does not require a new machine;
choose a new instance when you need independent machine state.

You might maintain a similar workstation for browser-based application
testing, documentation, database development or release preparation. Each
can have its own harness, tools and permissions. Be deliberate about the
accounts you authorize in each instance: a separate VM does not make actions
against a shared remote service independent or harmless.

## 4. Share a specialist's capabilities

The important distinction is between developing an agent and distributing
that development. You can develop an instance normally, then decide later that
its useful capabilities should become a recipe.

Here is a small example using the reviewer instance from the previous section.
Enter its shell:

```bash
fauxmarchy ssh shell-reviewer
```

The following commands run **inside the instance**. Install a review tool if you
need it, inspect what the instance has acquired, and select the tool for sharing:

```bash
sudo pacman -S --needed shellcheck
oc-state check --json
oc-state recipe discover --json
oc-state recipe select-software --manager pacman --name shellcheck \
  --why "The shared reviewer checks shell scripts with ShellCheck."
```

If you have developed a review skill, select its actual file as well. For
example, if your harness uses the following skill path and the file already
exists:

```bash
oc-state recipe select-file --kind skills \
  --target '~/.agents/skills/reviewer/SKILL.md' \
  --why "This skill contains the review procedure."
```

Select any necessary, nonsecret companion files individually. A selected
skill file does not automatically include every script or dependency it
references. Use the equivalent configuration, integration or artifact kind
for other relevant files. Selecting a file preserves its bytes and mode;
it does not guarantee that every harness will discover or use it.

Back on the host, export into a new directory and inspect its integrity:

```bash
fauxmarchy recipe export shell-reviewer ./recipes/shell-reviewer
fauxmarchy recipe check ./recipes/shell-reviewer
```

Inspect `recipe.json` and the selected file contents. Read the verification
commands and any unresolved requirements. A supported dependency may still be
unavailable at its recorded version. A discovered home-local executable
without a reconstruction method is not magically portable.

Put the reviewed directory in a Git repository if you want to distribute it.
The recipe contains selected capabilities, not a VM image. On a host with
a provisioned Fauxmarchy base, clone the recipe repository and run the
following commands from the directory containing the clone:

```bash
fauxmarchy create reviewer-copy -r ./shell-reviewer -o
fauxmarchy recipe check ./shell-reviewer reviewer-copy
```

Creation from a recipe makes a new instance, applies the declared dependencies
and files, and runs the required verification. The `-o` switch leaves its desktop
open; without `-l` or `-o`, the instance is left unloaded.
Review the receipt, log in to the harness if necessary and demonstrate the
actual review task. The manifest's integrity check alone does not prove the
agent performs the job well.

### Develop the recipe further

You or another developer can improve the reconstructed reviewer. Select
a newly required tool, revise a skill, or record a deliberate software
removal. Export a refreshed recipe from the developed instance:

```bash
fauxmarchy recipe export reviewer-copy ./shell-reviewer
fauxmarchy recipe check ./shell-reviewer
```

Review the diff in Git. Share the changed recipe through your normal
repository workflow. A recipient can apply it to an existing instance that
uses the same recipe identity:

```bash
fauxmarchy recipe apply ./shell-reviewer reviewer-copy
```

Review the proposed changes before confirming. Applying first loads a stopped
target so the proposal reflects actual installed state; if that comparison is
unavailable, no confirmation or application occurs. Use `-y` only when you
intend to apply them without a prompt. Exporting a new recipe needs no
confirmation; revising an existing one does.

Integrity-only recipe checks do not start an instance. A check against an
instance may load that existing guest to execute its functional checks and
leaves it loaded; it never creates an instance.

A removed package is omitted from fresh downstream installations; a package
subsequently reinstalled and reselected returns to the manifest. Existing
downstream installations do not have their packages automatically uninstalled
just because the upstream recipe no longer declares them. This protects
independently developed capabilities. Owned file changes and custom checks
are reconciled as part of the recipe lifecycle.

The point is to share a repeatable starting environment, then allow its
recipients to develop it further. A recipe is not a complete copy of an
agent's memory, conversation, filesystem or account.

## 5. Keep a recipe current

The planned source-aware update operation is distinct from applying a recipe.
It checks for newer dependencies without modifying either the recipe or any
instance:

```bash
fauxmarchy recipe update ./shell-reviewer
```

Use `-a` to accept individual dependency-consistent groups, or `-A` to accept
the whole compatible plan. The recipe changes; the instance does not. Review
and test the revised recipe before applying it. Omarchy plugin inclusion and
source-aware updates require additional implementation; they are not yet
established capabilities. See the [CLI reference](cli-reference.md#recipe-update).

## 6. What to preserve, and what not to share

Keep project source and history in the project's Git repository. Fauxmarchy
has two ordinary preservation artifacts:

| What you want | Mechanism |
| --- | --- |
| A reusable agent environment | Selected recipe and verification |
| Private files, settings and recorded state | Home archive |

`fauxmarchy delete dev` will offer to preserve either or both before
confirming deletion. Requested exports must be verified before the original
is removed. The home archive is a directory with `home.qcow2` and
`SHA256SUMS`. From that directory, `sha256sum -c SHA256SUMS` checks image
integrity independently of Fauxmarchy. Copy the image when restoring rather
than modifying the archival original. This verified directory is created by
the preservation workflow before deletion removes the source instance.

The home already contains `~/.fauxmarchy/`, including its journal and blobs.
No separate state archive is required. The home does not contain all changes
to the system disk, such as packages installed under `/usr` or changes to
`/etc`. Reconstruction of recorded system changes on a fresh base is planned;
report unrecorded and unsupported changes rather than promise identical
restoration. Keep private archives out of Git. Checksums do not encrypt them.

If a project uses Fauxmarchy in its development process, keep its reviewed
recipes in a tracked directory such as `fauxmarchy/`. Keep the actual image,
instance disks, SSH keys and private archives outside the project whenever
possible. If you deliberately use a local runtime directory named
`.fauxmarchy/`, add `/.fauxmarchy/` to the project's existing `.gitignore`.
This is a convention, not an automatic Fauxmarchy project initializer. Git
ignore rules do not remove already tracked files or protect secrets by
themselves. Do not ignore the shareable recipes.

Recipients should authenticate with their own accounts or specifically
authorized access. Select ordinary configuration for sharing; keep private
state in the home. Existing recipe validation excludes credential-shaped
material. A familiar secret-warning and explicit owner-override workflow is
under consideration, not yet supported. Do not expose credentials to a model,
logs, Git or unauthorized recipients. Home archives can contain tokens, session
data and private keys; keep them private and use appropriate encryption for
sensitive transfer. Path and content checks are useful defenses, not proof
that arbitrary selected files are safe.

Recipes execute verification commands and can install software. Read a recipe
from someone else as you would a setup script before running it. Keep work
that can affect external systems within explicitly authorized accounts and
scopes.

## 7. Operate a small development laboratory

You can manage instances through the optional Omarchy plugin or the CLI.
For repeated tests, use the CLI and the instance interface API rather than
opening a viewer and automating clicks in it.

```bash
fauxmarchy list --json
fauxmarchy status omarchy-test
fauxmarchy ssh omarchy-test 'git --version'
```

Consult [Agent onboarding](agent-onboarding.md) for the actual interfaces,
session boundaries, and HTTP endpoints. The host can submit prompts to an
identified instance's harness and observe its results; the human viewer is
not the only interface. A submitted prompt is not evidence of successful
work. Check the result of the task.

An instance uses disk space even when unloaded. Loaded instances also use
memory and CPU. Create as many as your machine and chosen inference
provider can reasonably support; unload those you are not using. A fresh conversation is a cheaper boundary when the
machine itself need not be independent.

The most useful arrangement may be a developer, an independent tester and a
small library of tested recipes rather than a large collection of disposable
agents.

## Where to go next

Start with one real task whose environment you would rather not change on
your workstation. Develop it in an instance. When it becomes useful, decide
what belongs in a shareable recipe and prove that another instance can use it.

See [DEVELOPMENT.md](../DEVELOPMENT.md) for host requirements and troubleshooting,
[Agent onboarding](agent-onboarding.md) for interfaces and operating boundaries,
and [the state design](design/state.md) for detailed recipe semantics.
