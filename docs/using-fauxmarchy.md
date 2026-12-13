# Using Fauxmarchy

Fauxmarchy provides two complementary ways of working: developing software
with an agent in its own computer, and developing the environment in which
that agent works. A developer may maintain an instance for a particular
discipline, use several instances to conduct independent experiments, or
distribute selected constituents of an environment to another developer.
The following examples describe those arrangements, rather than prescribing
a way of working for any particular project.

## Before beginning

Follow the [installation instructions](../README.md#getting-started) and
[host requirements](../DEVELOPMENT.md#requirements) to prepare the shared
Omarchy image. Each instance has its own system overlay and, ordinarily, its
own persistent home volume. Creating an instance does not load it; `-l`
loads it, and `-o` loads it and opens its interface. Closing the interface
does not unload the instance.

The examples use `fauxmarchy` on the host; if it is not on your PATH, use
`~/.local/bin/fauxmarchy` or `./fauxmarchy` from the installed tree.
When deliberately testing a development checkout, use its own `./fauxmarchy`. The default harness is Codex, but
`--harness native`, `--harness pi`, and `--harness hermes` are also
available. The native option uses the agent configured within the guest's
Omarchy installation, not the host's. Authenticate the chosen harness
inside the instance as necessary. Consult the [CLI reference](cli-reference.md)
for syntax, graphics options, and the effects of each command.

An **environment manifest** declares the selected constituents of an
environment, and the manifest together with its accompanying files
constitutes an **environment package**. The present implementation calls
these recipes: the commands are under `fauxmarchy recipe`, the creation
option is `-r`, and the manifest file is `recipe.json`. The adopted filename
`environment.json` and proposed `manifest` command have not yet been
implemented; the examples below use the working syntax.

## 1. An alternative environment for Omarchy development

Fauxmarchy provides an environment in which agents may develop and test
changes to Omarchy. In developing a plugin, for example, one might create
two instances from the same base image, one in which an agent develops
the plugin, and another in which a second agent tests it. The developer
may inspect and operate either instance, and may distribute the selected
tools and configuration of the test environment by means of an
environment package.

```bash
fauxmarchy create omarchy-dev -o
fauxmarchy create omarchy-test -o
fauxmarchy list
```

Give the first agent a development task, with a source checkout inside
its instance. Give the second agent the exact candidate revision, the
expected behavior, and the failure or test case it is to examine. For
example, when changing a plugin's configuration-reload behavior, have the
second agent reproduce the original failure, install the candidate, and
test reload, restart, and repeated use. Ask it to record the revision,
commands, and observed results without altering the candidate to make
the tests pass.

```bash
fauxmarchy open omarchy-dev
fauxmarchy open omarchy-test
fauxmarchy ssh omarchy-test 'uname -a; cat /etc/os-release'
```

The two instances have separate machine state; independent judgment
still depends on the instructions given to their agents. Both derive from
the same pinned Omarchy image, provisioned for Fauxmarchy, rather than
pristine installations of stock Omarchy. Tests that depend on stock
desktop configuration, physical graphics hardware, firmware, or the
installation process require an appropriate independent environment.
Concurrent use of different Omarchy base releases remains a planned
capability; see [CLI transition](cli-transition.md).

## 2. Reproduce an issue

A reported application failure may depend upon the versions of its
dependencies, desktop configuration, or particular working files. In a
separate instance, an agent may reconstruct those conditions and reduce
the failure to a test that another developer can run. Begin with a fresh
instance, then establish the relevant revisions, packages, settings, and
a minimal reproduction, using synthetic data where possible.

```bash
fauxmarchy create reproduction -o
fauxmarchy ssh reproduction
```

After the agent has reproduced the failure, select the tools and files
needed to reproduce it elsewhere. The environment-package procedure in
[section 4](#4-share-an-environment) can preserve those supported
constituents and verification checks. A second instance made from the
package can serve as a test environment for the proposed fix; document
any remaining manual prerequisites, and distinguish a successful
reconstruction from a demonstrated reproduction of the defect.

## 3. Develop a specialist

A developer maintaining shell-heavy projects might wish to equip an
agent with a particular set of linters, review skills, and test
procedures. Give the specialist a persistent instance in which to
install and exercise those tools, and refine its procedures against
actual projects. Its environment may be preserved between sessions
without keeping the computer running.

```bash
fauxmarchy create shell-reviewer -o
# After working in the instance:
fauxmarchy unload shell-reviewer
# When you need it again:
fauxmarchy open shell-reviewer
```

The instance retains its system overlay and home volume, so its software,
working files, and configuration survive an orderly shutdown. A new
conversation need not entail a new computer. Similar instances might be
developed for browser-based application testing, database development,
or documentation; each can have the tools and permissions appropriate
to its work.

## 4. Share an environment

An environment package permits one to distribute selected capabilities
of an instance without distributing its disks, personal files, or
authentication. As with an npm package manifest, the environment manifest
declares dependencies; it can also declare selected skills, configuration,
integrations, other files, and verification commands. A developer may
therefore establish a working environment, distribute its selected
constituents through Git, and permit recipients to develop it further.

For example, select ShellCheck in the reviewer instance from section 3.
Enter its shell from the host:

```bash
fauxmarchy ssh shell-reviewer
```

Run the following commands **inside the instance**. Install the tool if
necessary, inspect the changes, and select it for the package.

```bash
sudo pacman -S --needed shellcheck
oc-state check --json
oc-state recipe discover --json
oc-state recipe select-software --manager pacman --name shellcheck \
  --why "The shared reviewer checks shell scripts with ShellCheck."
```

If the reviewer has a skill that already exists at the following path,
select that file as well. Adjust the path to the actual skill location.

```bash
oc-state recipe select-file --kind skills \
  --target '~/.agents/skills/reviewer/SKILL.md' \
  --why "This skill contains the review procedure."
```

Select any necessary nonsecret companion files individually, using the
appropriate kind for configuration, integrations, or artifacts. A skill
file does not necessarily include every script or dependency it
references, and selecting the file does not guarantee that another
harness will discover it. Export from the running instance, then check
the package from the host.

```bash
fauxmarchy recipe export shell-reviewer ./environments/shell-reviewer
fauxmarchy recipe check ./environments/shell-reviewer
```

Inspect `recipe.json`, the selected files, unresolved requirements, and
verification commands. Review their contents before committing the
directory to Git; credential detection is not proof of the absence of
secrets. A recorded package version may be unavailable, and a home-local
executable without a reconstruction method may require manual
installation. Share the package only after reviewing those limitations.

A recipient with Fauxmarchy and a provisioned base image may clone the
environment repository and create an instance from its package. For
example, if the clone is named `shell-reviewer`:

```bash
fauxmarchy create reviewer-copy -r ./shell-reviewer -o
fauxmarchy recipe check ./shell-reviewer reviewer-copy
```

Creation installs the declared dependencies and files, and runs the
declared verification checks. Without `-l` or `-o`, the instance is left
unloaded after installation. Review the result, authenticate the harness
as necessary, and demonstrate the intended review task; a passing
integrity check establishes neither that every dependency is available
nor that the agent performs the job well.

### Revise a shared environment

A recipient may select a newly required tool, revise a skill, or record
a deliberate removal. Exporting from the developed instance to the
same package reconciles the selected capabilities, preserving its
identity. Review the resulting Git diff before distributing the change.

```bash
fauxmarchy recipe export reviewer-copy ./shell-reviewer
fauxmarchy recipe check ./shell-reviewer
```

Another recipient may apply the revision to an existing instance that
belongs to the same package identity.

```bash
fauxmarchy recipe diff ./shell-reviewer reviewer
fauxmarchy recipe apply ./shell-reviewer reviewer
```

The comparison command requires a running target. Application loads a
stopped target before asking for confirmation, so that the proposed
changes are based on installed state; if the comparison is unavailable,
application is refused. Export to a new directory needs no confirmation,
whereas revision of an existing package and application to an existing
instance do. The `-y` option waives those prompts, not validation or
ownership checks.

A removed dependency is omitted from fresh installations, but is not
automatically uninstalled from existing recipients' environments merely
because it has been removed from the manifest. Owned file changes and
custom verification checks are reconciled as part of the package
lifecycle. Integrity-only checks do not start an instance, whereas checks
against an existing instance may load it, execute the declared commands,
and leave it loaded.

## 5. Keep an environment current

A shared environment can be developed and exported again as its
dependencies and selected files change. A separate, source-aware update
operation is planned to discover newer dependency versions and propose
compatible revisions to the manifest without changing an instance.
That operation, automatic reconstruction of selected Omarchy plugins and
their settings, and concurrent support for multiple base images remain
unfinished. The [CLI reference](cli-reference.md#recipe-update) and
[transition guide](cli-transition.md) distinguish these plans from
the available commands.

## 6. Preserve and reuse a home volume

Suppose a developer wishes to retain an agent's working files, settings,
and login state while giving it another instance. A home volume is
separate from the system overlay and can be preserved independently of
it. In contrast to an environment package, which is meant for distribution,
the home volume retains private state, including the home-local state journal.

To retire an instance while retaining its home volume, use the following
command. It offers environment export and home preservation, and requires
final confirmation before deletion. If requested preservation fails, the
original is retained.

```bash
fauxmarchy delete dev --keep-home ./archives/dev-home
```

After successful preservation, the archive directory contains
`home.qcow2` and `SHA256SUMS`. Verify its checksum, then create a new
instance with a **copy** of the archived volume.

```bash
(cd ./archives/dev-home && sha256sum -c SHA256SUMS)
fauxmarchy create dev-next --home ./archives/dev-home/home.qcow2 -o
```

The home may alternatively be attached in place, using an existing,
independently stored working volume.

```bash
fauxmarchy create dev-alt --home-ref /path/to/working-home.qcow2
```

That permits successive instances to use the same home without copying
it. Ensure every other instance using the volume is unloaded before
loading the next one; never attach a writable home simultaneously to
running instances, and do not use the archival original as a writable
volume. Live swapping is not provided by these commands. Neither a
copied nor an attached home can currently be combined with package-based
creation in a single operation.

A home archive is not a complete system backup: it does not contain
system-disk changes under paths such as `/usr` and `/etc`. Automatic
reconstruction of recorded system changes from the journal on a new
base remains unfinished. A checksum establishes copy integrity, not
confidentiality or a successful restoration.

Home volumes may contain passwords, tokens, keys, and session data; keep
them private, and encrypt sensitive archives when transferring them.
Keep project source in its repository, and put reviewed environment
packages in a tracked directory if they belong with that source.
Keep actual instance disks, keys, and archives out of Git. A local
runtime directory named `.fauxmarchy/` may be excluded with
`/.fauxmarchy/` in the project's existing `.gitignore`; this is a
convention, not an automatic project initializer.

## 7. Manage a development environment from the host

A developer may manage a collection of instances directly or give a
host-side agent the responsibility. The CLI exposes their lifecycle and
status, SSH gives access to their shells, and the instance API permits
interaction with the selected guest harness without opening its viewer.
A second model is unnecessary for ordinary shell-based tests.

```bash
fauxmarchy list --json
fauxmarchy status omarchy-test
fauxmarchy ssh omarchy-test 'git --version'
```

The optional [Omarchy plugin](https://github.com/benJephunneh/fauxmarchy-plugin)
provides a desktop interface to instance management. Consult
[Agent onboarding](agent-onboarding.md) for guest tools, authentication,
and session boundaries, and the [API reference](API.md) for host-side
programmatic interaction. Observe the results of agent tasks rather than
equating submission with completion.

Separate computers provide separate machine state, not separate authority
over a shared account or external service. Review packages and their
verification commands before running them, and authorize the accounts
and scopes required by each instance. Loaded instances consume host
memory and CPU, and unloaded ones still occupy disk space; choose the
number of instances according to the work and available resources.

For more detail, see [Development](../DEVELOPMENT.md), the
[CLI reference](cli-reference.md), and the [state design](design/state.md).
