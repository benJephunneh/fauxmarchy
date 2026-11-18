/**
 * Harness adapters.
 *
 * pi is the only harness this service drives as a long-lived RPC session, so it
 * stays the default and the subagent/planning/delegation paths keep using it
 * directly. The main session can be pointed at another harness through
 * AGENT_HARNESS; those run one process per turn and are translated into the
 * same event shapes the hypervisor already consumes.
 *
 * On an Omarchy guest the harness a user picks with `omarchy default agent` is
 * the natural default, so that is what `fromOmarchyDefault()` reports.
 */

const { settings } = require("../config");
const pi = require("./pi");
const hermes = require("./hermes");
const codex = require("./codex");
const omarchyAgent = require("./omarchy");

const HARNESSES = { pi, hermes, codex, "omarchy": omarchyAgent };

function selected() {
  return process.env.AGENT_HARNESS || settings.AGENT_HARNESS || "pi";
}

function get(name) {
  return HARNESSES[name] || HARNESSES.pi;
}

function list() {
  return Object.keys(HARNESSES);
}

/**
 * Ask the guest's Omarchy which harness it would launch, so the sandbox follows
 * the same selection a person would make on a real desktop.
 */
function fromOmarchyDefault() {
  try {
    const { execFileSync } = require("child_process");
    const out = execFileSync("omarchy-default-agent", [], {
      encoding: "utf8",
      timeout: 4000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

module.exports = { get, selected, list, fromOmarchyDefault, HARNESSES };
