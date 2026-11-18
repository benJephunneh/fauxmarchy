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
const { spawnSync } = require("child_process");

// Omarchy keeps one instruction file for every harness and links it into each
// harness's own global file, so writing here is how a persona reaches Hermes.
function instructionsPath() {
  return path.join(process.env.HOME || os.homedir(), ".agents", "AGENTS.md");
}

const MCP_BUNDLE = "/opt/open-computer/mcp-server.cjs";

/**
 * Register the desktop tool server with Hermes, at the moment Hermes is about to
 * run.
 *
 * Doing it during image provisioning could never work: the bundle is uploaded
 * after provisioning, and Hermes is installed per-user afterwards, so both
 * preconditions were false on every fresh image — the guest silently had no
 * desktop tools. Registering here keys off the harness that is actually in use,
 * which is also why no other harness is installed just to please the check.
 *
 * Idempotent and cheap: one `hermes mcp list` per launch.
 */
function ensureTools() {
  if (!fs.existsSync(MCP_BUNDLE)) {
    console.error(`[hermes] ${MCP_BUNDLE} missing; desktop tools will not be available`);
    return;
  }
  const listed = spawnSync("hermes", ["mcp", "list"], { encoding: "utf8" });
  if (listed.error) {
    console.error(`[hermes] could not run hermes: ${listed.error.message}`);
    return;
  }
  const out = `${listed.stdout || ""}${listed.stderr || ""}`;
  if (/open-computer/.test(out)) return;

  const added = spawnSync(
    "hermes",
    ["mcp", "add", "open-computer", "--command", "node", "--args", MCP_BUNDLE],
    { encoding: "utf8" },
  );
  const addOut = `${added.stdout || ""}${added.stderr || ""}`;
  if (added.status !== 0 && !/exist/i.test(addOut)) {
    console.error(`[hermes] could not register desktop tools: ${addOut.trim()}`);
  }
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
  ensureTools,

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
