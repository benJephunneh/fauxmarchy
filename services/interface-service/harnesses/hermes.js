/**
 * Hermes, run as a one-turn-per-process harness.
 *
 * `hermes chat --format stream-json -q` writes newline-delimited JSON:
 * a `system` init, `text` deltas, `tool_use`/`tool_result` pairs, and one
 * terminal `result` with token counts and the session id. That is enough to
 * feed the same hypervisor events pi produces, so the UI and the loop
 * detectors work unchanged.
 *
 * Follow-up prompts resume the same Hermes session by id instead of keeping a
 * process alive, which is the difference between this and pi's RPC mode.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

// Omarchy keeps one instruction file for every harness and links it into each
// harness's own global file, so writing here is how a persona reaches Hermes.
function instructionsPath() {
  return path.join(process.env.HOME || os.homedir(), ".agents", "AGENTS.md");
}

function writeInstructions(systemPrompt) {
  if (!systemPrompt) return null;
  const file = instructionsPath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, systemPrompt.trim() + "\n", "utf8");
    return file;
  } catch (err) {
    console.error(`[hermes] could not write instructions: ${err.message}`);
    return null;
  }
}

module.exports = {
  name: "hermes",
  persistent: false,
  steer: false,
  tools: "mcp",
  needsExtensionFlags: false,

  build({ prompt, model, resumeId }) {
    const args = ["chat", "--format", "stream-json", "--yolo"];
    if (model) args.push("-m", model);
    if (resumeId) args.push("--resume", resumeId);
    args.push("-q", prompt);
    return {
      cmd: "hermes",
      args,
      env: { ...process.env, HERMES_SESSION_SOURCE: "open-computer" },
    };
  },

  writeInstructions,

  translate(event) {
    switch (event.type) {
      case "system":
        return {
          type: "message_start",
          message: { role: "assistant", content: [] },
          session_id: event.session_id,
        };
      case "text":
        return {
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: event.text || "" },
        };
      case "tool_use":
        return {
          type: "tool_execution_start",
          toolName: event.name,
          args: event.input || {},
        };
      case "tool_result":
        return {
          type: "tool_execution_end",
          toolName: event.name,
          isError: !!event.is_error,
          result: { content: [{ type: "text", text: event.output || "" }] },
        };
      case "result":
        return {
          type: "message_end",
          usage: {
            input_tokens: event.tokens?.input,
            output_tokens: event.tokens?.output,
          },
          session_id: event.session_id,
          finalText: event.text,
          exitCode: event.exit_code,
        };
      default:
        return null; // progress/reasoning events are not part of the contract
    }
  },

  resumeIdFrom(event) {
    if (event.type === "system" || event.type === "result") {
      return event.session_id || null;
    }
    return null;
  },
};
