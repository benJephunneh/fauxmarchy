/**
 * Codex, run as a one-turn-per-process harness.
 *
 * The reason this adapter matters: Codex authenticates against a ChatGPT
 * subscription (`codex login`), so the chat box can drive the desktop for
 * somebody who will not stand up API billing. Same one-process-per-turn shape as
 * Hermes — `codex exec --json` writes JSONL and `codex exec resume <id>` carries
 * the conversation forward.
 *
 * Event shapes, verified against codex-cli 0.170:
 *   {"type":"thread.started","thread_id":"…"}
 *   {"type":"item.started","item":{"type":"command_execution","command":"…","status":"in_progress"}}
 *   {"type":"item.completed","item":{"type":"command_execution","command":"…","aggregated_output":"…","exit_code":0}}
 *   {"type":"item.completed","item":{"type":"agent_message","text":"…"}}
 *   {"type":"turn.completed","usage":{"input_tokens":…,"output_tokens":…}}
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const MCP_BUNDLE = "/opt/open-computer/mcp-server.cjs";
const MCP_SERVER_NAME = "open-computer";

function instructionsPath() {
  return path.join(process.env.HOME || os.homedir(), ".agents", "AGENTS.md");
}

/**
 * Codex reads AGENTS.md from the working directory and from ~/.codex, not from
 * ~/.agents — the shared path Omarchy links into the other harnesses. Writing only
 * there meant Codex ran with no instructions at all: it fell back to bash, launched
 * GUI apps from the shell, and linked a local file where a deliverable belonged,
 * all of which the rules forbid. So the text goes to both places.
 */
function codexInstructionsPath() {
  return path.join(process.env.HOME || os.homedir(), ".codex", "AGENTS.md");
}

// ─── Model settings ────────────────────────────────────────────────────────
// Codex knows its own catalog (`codex debug models`) and its own config file.
// Hardcoding model names in the app would rot — the catalog already carries
// twelve slugs, several of which did not exist a version ago — so the config
// panel reads the catalog from the installed binary and writes the choice into
// the same config.toml Codex reads.

function configPath() {
  return path.join(process.env.HOME || os.homedir(), ".codex", "config.toml");
}

function readConfigText() {
  try {
    return fs.readFileSync(configPath(), "utf8");
  } catch {
    return "";
  }
}

function readSettings() {
  const text = readConfigText();
  const pick = (key) => {
    const m = text.match(new RegExp(`^${key}\\s*=\\s*"([^"]*)"`, "m"));
    return m ? m[1] : null;
  };
  return {
    model: pick("model"),
    effort: pick("model_reasoning_effort"),
    service_tier: pick("service_tier"),
    config_path: configPath(),
  };
}

/** Top-level keys must precede tables, or Codex ignores them silently. */
function setConfigKeys(pairs) {
  const file = configPath();
  let text = readConfigText();
  for (const [key, value] of Object.entries(pairs)) {
    if (value === null || value === undefined) continue;
    const line = `${key} = ${JSON.stringify(String(value))}`;
    const re = new RegExp(`^${key}\\s*=.*$`, "m");
    if (re.test(text)) {
      text = text.replace(re, line);
      continue;
    }
    const table = text.search(/^\[/m);
    text = table === -1
      ? `${text.trimEnd()}\n${line}\n`
      : `${text.slice(0, table)}${line}\n${text.slice(table)}`;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return readSettings();
}

/**
 * The catalog, reduced to what a picker needs. `codex debug models` emits the
 * full system prompt per model — ~93 KB — so nothing large is forwarded.
 */
function listModels() {
  const r = spawnSync("codex", ["debug", "models"], {
    encoding: "utf8",
    timeout: 20000,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HOME: process.env.HOME || os.homedir() },
  });
  if (r.status !== 0) {
    return { ok: false, error: (r.stderr || r.stdout || "codex debug models failed").trim().slice(0, 300) };
  }
  let parsed;
  try {
    parsed = JSON.parse(r.stdout);
  } catch (err) {
    return { ok: false, error: `could not parse the catalog: ${err.message}` };
  }
  const models = (parsed.models || []).map((m) => ({
    slug: m.slug,
    display_name: m.display_name || m.slug,
    description: m.description || "",
    default_effort: m.default_reasoning_level || null,
    efforts: (m.supported_reasoning_levels || []).map((l) => l.effort),
  }));
  return { ok: true, models };
}

function writeInstructions(systemPrompt) {
  if (!systemPrompt) return null;
  const body = systemPrompt.trim() + "\n";
  let written = null;
  for (const file of [instructionsPath(), codexInstructionsPath()]) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, body, "utf8");
      written = file;
    } catch (err) {
      console.error(`[codex] could not write instructions to ${file}: ${err.message}`);
    }
  }
  return written;
}

/**
 * Give Codex the desktop tools by declaring the MCP server in its own config.
 *
 * Hermes takes `mcp add`; Codex takes a TOML file, so the registration has to
 * live where that harness looks. Written at launch rather than during image
 * provisioning because the bundle and the harness both arrive after provisioning
 * — the same trap that left the Hermes path with no tools at all.
 */
function ensureTools() {
  if (!fs.existsSync(MCP_BUNDLE)) {
    console.error(`[codex] ${MCP_BUNDLE} missing; desktop tools will not be available`);
    return;
  }
  const dir = path.join(process.env.HOME || os.homedir(), ".codex");
  const file = path.join(dir, "config.toml");
  const header = `[mcp_servers.${MCP_SERVER_NAME}]`;

  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    text = "";
  }

  // A brand-new agent has no config.toml until Codex writes one, and the default it
  // writes is xhigh — 30-60 s before the first token. Set medium once; a value the
  // user has chosen is theirs and is never overwritten.
  let next = text;
  if (!/^model_reasoning_effort\s*=/m.test(next)) {
    next = `model_reasoning_effort = "medium"\n${next}`;
  }

  if (!next.includes(header)) {
    const block = [
      "",
      header,
      `command = "node"`,
      `args = ["${MCP_BUNDLE}"]`,
      "",
      "# Codex refuses to start a server it has not been told to trust; this is the",
      "# same bundle the other harnesses use, run as this same user.",
      `[mcp_servers.${MCP_SERVER_NAME}.env]`,
      `OPEN_COMPUTER_MCP = "1"`,
      "",
    ].join("\n");
    next = `${next}${next.endsWith("\n") || !next ? "" : "\n"}${block}`;
  }

  if (next === text) return;

  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, next, "utf8");
    console.error(`[codex] registered desktop tools in ${file}`);
  } catch (err) {
    console.error(`[codex] could not register desktop tools: ${err.message}`);
  }
}

module.exports = {
  name: "codex",
  persistent: false,
  steer: false,
  tools: "mcp",
  needsExtensionFlags: false,
  // Codex authenticates with `codex login`, so the chat box must not demand an API
  // key before letting it run. This flag is what the prompt route consults.
  requiresApiKey: false,
  ensureTools,

  // The config panel reads the catalog from `codex debug models` rather than a
  // hardcoded list, so a model this build has never heard of still appears.
  hasModelPicker: true,
  listModels,
  readSettings,
  setConfigKeys,

  build({ prompt, resumeId }) {
    // --dangerously-bypass-approvals-and-sandbox because this guest *is* the
    // sandbox: there is no host to protect the agent from, and a chat box that
    // stops to ask for approval has no one to answer it.
    //
    // No -m. The sandbox's model setting is chosen for API-key providers, and
    // Codex with a ChatGPT account rejects those names outright ("the
    // 'gpt-5-codex' model is not supported when using Codex with a ChatGPT
    // account"). Codex picks from its own config and the account's entitlement,
    // which is the only combination that actually runs.
    const common = ["--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox"];
    // Fast mode is the catalog's default tier on GPT-6 and Luna and bills at
    // 2.5x on a ChatGPT login. Passing the tier here makes "standard" hold even
    // if config.toml is rewritten or a user's file says otherwise; /fast in the
    // TUI stays available for anyone who wants the speed.
    common.push("-c", 'service_tier="standard"');
    const args = ["exec"];
    if (resumeId) {
      // `codex exec resume` has its own option set and rejects -C:
      // "error: unexpected argument '-C' found". The child already runs with
      // HOME as its cwd, so resume inherits the right directory either way.
      args.push("resume", resumeId, ...common);
    } else {
      args.push(...common);
      args.push("-C", process.env.HOME || os.homedir());
    }
    args.push(prompt);

    // Codex reads OPENAI_* from the environment and switches to API-key auth when
    // it sees them. The service exports those for pi and for the chat box's model
    // settings, so inheriting them silently replaced the ChatGPT subscription with
    // whatever endpoint was configured — which answered "Got it." and never ran a
    // tool. A subscription login means those variables must not reach codex.
    const env = { ...process.env };
    for (const key of ["OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_MODEL", "CODEX_API_KEY", "OPENAI_ORG_ID"]) {
      delete env[key];
    }
    return { cmd: "codex", args, env };
  },

  writeInstructions,

  translate(event) {
    const item = event.item || {};
    switch (event.type) {
      case "thread.started":
        return {
          type: "message_start",
          message: { role: "assistant", content: [] },
          session_id: event.thread_id,
        };
      case "item.started":
      case "item.completed": {
        const started = event.type === "item.started";
        switch (item.type) {
          case "agent_message":
            // Codex sends whole messages, not deltas.
            return started
              ? null
              : { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: item.text || "" } };
          case "command_execution":
            return started
              ? { type: "tool_execution_start", toolName: "bash", args: { command: item.command } }
              : {
                  type: "tool_execution_end",
                  toolName: "bash",
                  isError: typeof item.exit_code === "number" && item.exit_code !== 0,
                  result: {
                    content: [{ type: "text", text: item.aggregated_output || `(exit ${item.exit_code})` }],
                  },
                };
          case "mcp_tool_call":
            return started
              ? {
                  type: "tool_execution_start",
                  toolName: `${item.server || "mcp"}.${item.tool || "tool"}`,
                  args: item.arguments || {},
                }
              : {
                  type: "tool_execution_end",
                  toolName: `${item.server || "mcp"}.${item.tool || "tool"}`,
                  isError: item.status === "failed",
                  result: {
                    content: [
                      {
                        type: "text",
                        text:
                          typeof item.result === "string"
                            ? item.result
                            : JSON.stringify(item.result ?? item.error ?? ""),
                      },
                    ],
                  },
                };
          case "reasoning":
            return null; // not part of the contract
          default:
            return null;
        }
      }
      case "turn.completed":
        return {
          type: "message_end",
          usage: {
            input_tokens: event.usage?.input_tokens,
            output_tokens: event.usage?.output_tokens,
          },
        };
      case "turn.failed": {
        // Codex reports a refused or failed turn as its own event. Without this
        // the UI sits on an empty turn with no explanation — which is how the
        // unsupported-model failure first looked.
        const reason = event.error?.message || "unknown error";
        // 401 here means the login expired or was never done; say so in the terms
        // the user has, which is the config panel, not an HTTP status.
        const hint = /401|unauthorized|not logged in|missing bearer/i.test(reason)
          ? "Codex is not logged in — open Config and press “Log in to Codex”."
          : null;
        return {
          type: "message_end",
          finalText: hint ? `Codex could not run: ${hint}\n\n(${reason})` : `Codex could not run: ${reason}`,
          usage: {},
        };
      }
      case "error":
        return event.message
          ? { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: `\n[codex] ${event.message}\n` } }
          : null;
      default:
        return null; // turn.started, errors (hook warnings), etc.
    }
  },

  resumeIdFrom(event) {
    if (event.type === "thread.started") return event.thread_id || null;
    return null;
  },
};
