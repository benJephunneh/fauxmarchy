/**
 * Any harness Omarchy wires, driven through its own launcher.
 *
 * `omarchy agent prompt --inline "<task>"` runs whatever `omarchy default agent`
 * names, with that harness's auto-approve flag, without opening a terminal
 * window. Two dozen CLIs come for free this way, but the launcher prints human
 * text rather than a protocol, so a turn is reported as one text delta per line
 * and the process exit is the end of the turn.
 */

module.exports = {
  name: "omarchy",
  persistent: false,
  steer: false,
  tools: "launcher",
  needsExtensionFlags: false,

  build({ prompt }) {
    return {
      cmd: "omarchy",
      args: ["agent", "prompt", "--inline", prompt],
      env: process.env,
    };
  },

  translate() {
    return null; // handled by the line reader below
  },

  // Text-only harness: each non-empty line is progress the user can watch.
  translateLine(line) {
    const text = String(line).trimEnd();
    if (!text) return null;
    return {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: text + "\n" },
    };
  },
};
