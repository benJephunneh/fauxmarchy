# VM lifecycle baseline

This note records the sanitized evidence for the lifecycle correction at the
browser-proficiency checkpoint. It contains no credentials, guest logs, or
historical conversation records.

## Cause established

The original browserbaseline failure was QEMU's qcow2 write-lock refusal:

```text
Failed to get "write" lock
Is another process using the image [.../agents/browserbaseline/disk.qcow2]?
```

The old CLI treated a missing or stale `qemu.pid` as `stopped` and trusted any
live PID without checking what process owned it. The restricted host inspection
could not see the lock-holder's process, while a host-level inspection later
found a live QEMU command line using the exact browserbaseline system and home
volumes. The lock was therefore doing the right thing; lifecycle tracking was
not authoritative.

## Corrected behavior

`inspectVm` identifies a guest only when all of these agree:

- the executable is `qemu-system-x86_64`;
- `-drive` names the expected system disk;
- `-pidfile` names the expected tracking file; and
- `-monitor` names the expected monitor socket.

If the pidfile is absent, an exact command-line match is recovered into a new
pidfile. A reused PID, an inaccessible command line, or a locked disk with no
visible owner is never treated as a safely stopped VM. Disk operations and
destruction refuse unresolved state. Force-stop removes tracking metadata only
after process termination has been observed.

Starts use an exclusive per-VM start lock and repeat the identity check after
acquiring it, preventing concurrent launchers from racing into QEMU. Existing
JSON fields for `running` and `stopped` remain unchanged; unresolved state is
reported additively as `status: "unknown"` with a sanitized lifecycle detail.

## Reproduction

From the repository root, with the disposable `browserbaseline` agent present:

```sh
./open-computer --json status browserbaseline
./open-computer --json down browserbaseline
./open-computer --json status browserbaseline
./open-computer --json up browserbaseline --graphics none
```

The host-level run demonstrated all of the following:

1. A start against the pre-existing lock was rejected by QEMU; no lock bypass
   or disk operation was attempted.
2. Status recovered the live guest by matching its QEMU command line.
3. Graceful stop completed through SSH and left the agent stopped.
4. Restart succeeded with a new verified QEMU process.
5. Moving only `qemu.pid` aside while the guest was running, then running
   `status`, recovered the pidfile from the exact QEMU command line.
6. The same home volume remained attached throughout; no destroy, copy, or
   golden-image rebuild was performed.

The actual guest was left running after the restart for continuation of the
credential-broker work.

## Automated evidence

`cli/src/vm.test.ts` covers:

- missing-pidfile recovery from an exact synthetic `/proc` command line;
- PID reuse detection without terminating the unrelated process; and
- exclusion of a second launcher by the start lock.

The CLI typecheck and full test suite passed: 50 tests, 0 failures.
