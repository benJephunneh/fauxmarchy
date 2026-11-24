import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawn } from "child_process";
import vault from "./vault-client.js";

// One tool, because the whole point is that the password never enters this
// conversation. The agent can ask for a fill; it cannot ask for the secret.
//
// The shape of a call is closed on purpose: account, origin, selector, purpose.
// There is no effect parameter, so there is nothing to be clever with — the only
// action this tool can request is "type this account's password into that field on
// this origin", and the broker hashes exactly that.
//
// The secret, when it comes back, goes straight into cdp-fill.js on stdin. It is
// never returned in the tool result, never written to a file, and never logged.

const CDP_FILL_SCRIPT = "/opt/open-computer/interface-service/utils/cdp-fill.js";
const POLL_INTERVAL_MS = 2000;
const WAIT_BUDGET_MS = 4 * 60 * 1000;

function text(body: string) {
  return { content: [{ type: "text" as const, text: body }], details: {} };
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Hand the secret to the typing helper and return only what the helper said. */
function fillWith(secret: string, selector: string, origin: string): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn("node", [CDP_FILL_SCRIPT, selector, origin], {
      env: { ...process.env, NODE_PATH: "/opt/open-computer/node_modules" },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("error", (e) => resolve(`could not start the typing helper: ${e.message}`));
    child.on("close", (code) => {
      const message = (code === 0 ? out : err).trim();
      // Belt and braces: if a helper ever echoed its input, it does not leave here.
      resolve(secret && message.includes(secret) ? message.split(secret).join("[redacted]") : message);
    });
    child.stdin.end(secret);
  });
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "vault_use",
    label: "Use a stored password",
    description:
      "Ask the user to authorize one password fill, then type that password into a field on the " +
      "current page. The user approves on their own device; the password is never returned to you " +
      "and you must never ask for it. Returns whether the fill happened — not the password. " +
      "Use this instead of asking the user to paste a credential, and instead of typing one you " +
      "were given. If the user declines, the answer is 'denied' and you should stop and ask what " +
      "they would prefer.",
    parameters: Type.Object({
      account: Type.String({
        description: "Which stored account to use, e.g. 'pandastack'. Must be one the user has already recorded on the host.",
      }),
      origin: Type.String({
        description: "The page's origin, scheme and host only, e.g. 'https://app.pandastack.io'. The fill is refused if the page is anywhere else.",
      }),
      selector: Type.String({
        description: "CSS selector for the password field, e.g. 'input[type=password]'.",
      }),
      purpose: Type.String({
        description: "One sentence the user will read on their phone: what this fill is for. Be specific and honest — it is displayed under the effect, not instead of it.",
      }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const { account, origin, selector, purpose } = params as {
        account: string; origin: string; selector: string; purpose: string;
      };

      const asked = await vault.requestFill({ account, origin, selector, purpose });
      if (!asked.ok) return text(`Could not ask for authorization: ${asked.error}`);

      const { id, short_digest } = asked.data as { id: string; short_digest: string };
      const deadline = Date.now() + WAIT_BUDGET_MS;
      let state = "pending";

      while (Date.now() < deadline) {
        await sleep(POLL_INTERVAL_MS);
        const s = await vault.status(id);
        if (!s.ok) {
          // A transient broker failure should not cancel an approval the user is
          // still looking at; keep waiting until the budget runs out.
          continue;
        }
        state = (s.data as { state: string }).state;
        if (state !== "pending") break;
      }

      if (state === "denied") return text("The user denied it. Do not retry; ask them what they want instead.");
      if (state === "expired") return text("The authorization expired unanswered. Ask again only if it is still needed.");
      if (state === "pending") return text(`Still waiting for approval after ${Math.round(WAIT_BUDGET_MS / 60000)} minutes (request ${id}).`);
      if (state !== "approved") return text(`The request ended as '${state}' (${id}); nothing was typed.`);

      const got = await vault.redeem({ id, origin, selector });
      if (!got.ok) return text(`Authorized, but the secret was not released: ${got.error}`);

      const secret = String((got.data as { secret: string }).secret);
      const typed = await fillWith(secret, selector, origin);
      return text(
        `${typed || "Typed."} (approval ${short_digest}${id ? `, request ${id}` : ""}). ` +
          "The password was not shown to you and must not be requested.",
      );
    },
  });
}
