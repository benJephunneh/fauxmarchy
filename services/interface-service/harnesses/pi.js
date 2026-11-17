/**
 * pi, the harness this service was built around.
 *
 * argv is built in ../pi/process.js (it needs the LLM proxy wiring), and pi
 * already emits the event shapes the hypervisor consumes, so this adapter only
 * declares what the seam needs to know about it.
 */

module.exports = {
  name: "pi",
  // Long-lived: one process, prompts written to stdin over RPC.
  persistent: true,
  steer: true,
  tools: "extensions",
  needsExtensionFlags: true,
  build() {
    return null; // launchPiProcess owns argv construction
  },
  translate(event) {
    return event; // already in the hypervisor's shapes
  },
  resumeIdFrom() {
    return null;
  },
};
