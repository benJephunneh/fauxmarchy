/**
 * One line about changes nobody recorded, for the agent's instructions.
 *
 * The prompt asks the agent to record what it changes; this is what notices when
 * it did not. Silent when the manifest is current — a turn carrying "no drift" is
 * a turn paying tokens to say nothing.
 */
"use strict";

const fs = require("fs");
const { execFileSync } = require("child_process");

const OC_STATE = process.env.OC_STATE_BIN || "/usr/local/bin/oc-state";
const DRIFT_LIMIT = 6;

function driftSection(opts = {}) {
  const bin = opts.bin || OC_STATE;
  try {
    if (!fs.existsSync(bin)) return "";
    const out = execFileSync(bin, ["check", "--json"], {
      encoding: "utf8",
      timeout: 8000,
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 4 * 1024 * 1024,
    });
    const { drift, stale } = JSON.parse(out);
    // A stale baseline means the machine is a different image than the manifest
    // was taken against; the diff would describe the image, not anyone's changes.
    if (stale || !drift || !drift.count) return "";

    const items = [];
    const add = (list, fmt) => {
      for (const item of list || []) items.push(fmt(item));
    };
    add(drift.packages.added, (p) => `package ${p} installed`);
    add(drift.packages.removed, (p) => `package ${p} removed`);
    add(drift.units.added, (u) => `unit ${u} enabled`);
    add(drift.units.removed, (u) => `unit ${u} disabled`);
    add(drift.config.added, (c) => `${c} created`);
    add(drift.config.changed, (c) => `${c} changed`);
    add(drift.config.removed, (c) => `${c} deleted`);

    const shown = items.slice(0, DRIFT_LIMIT);
    const rest = drift.count - shown.length;
    return (
      `\n\nUnrecorded changes: ${drift.count} change(s) on this machine are not in the state manifest — ` +
      shown.join("; ") +
      (rest > 0 ? `; and ${rest} more` : "") +
      ". If any are yours and are meant to stay, record them with record_state (area, key, value, why, verify). " +
      "If they were scratch, revert them."
    );
  } catch {
    // A machine without oc-state, or an inventory that ran long, must not break a
    // turn: the manifest is a safety net, not a dependency of talking to the user.
    return "";
  }
}

module.exports = { driftSection, OC_STATE, DRIFT_LIMIT };
