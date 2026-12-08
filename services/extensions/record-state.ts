import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { execFileSync } from "child_process";

// The manifest lives inside the guest, and so does the tool that writes it:
// `oc-state` is installed at /usr/local/bin by the bake, so the agent records
// state through the same code the service reports from.
const OC_STATE = "/usr/local/bin/oc-state";

function ocState(args: string[]): { ok: boolean; out: string } {
  try {
    const out = execFileSync(OC_STATE, args, {
      encoding: "utf8",
      timeout: 60000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { ok: true, out: out.trim() };
  } catch (err: any) {
    const out = `${err.stdout || ""}${err.stderr || ""}`.trim() || err.message;
    return { ok: false, out };
  }
}

function text(body: string) {
  return { content: [{ type: "text" as const, text: body }], details: {} };
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "record_state",
    label: "Record State",
    description:
      "Record a settled change to this machine in the state manifest, so a fresh machine can be converged " +
      "to it later without a multi-gigabyte disk image. Call this after installing software, changing a " +
      "setting, or settling a preference with the user — not for scratch files or intermediate work. " +
      "`why` is required: it is the whole reason this exists rather than a diff. `verify` should be a shell " +
      "command that fails when the state is wrong (e.g. 'codex login status | grep -q Logged'). " +
      "Never record passwords, tokens or keys: name the credential instead and it is re-obtained by logging " +
      "in on restore. For a plugin or file that must travel as bytes, pass its path as `artifact`. " +
      "Set `shareable` only for entries safe to publish in a recipe; it is false by default. " +
      "For package-manager provenance and deliberate operational selection, use the guest commands " +
      "`oc-state software record-install` and `oc-state recipe select-software` after the install.",
    parameters: Type.Object({
      area: Type.String({
        description: "Which part of the machine: mail, model, plugins, desktop, packages, network…",
      }),
      key: Type.String({ description: "A short name within the area, e.g. 'address', 'effort', 'bar_side'." }),
      value: Type.String({ description: "What it now is. For credentials, the name of the credential, not its value." }),
      why: Type.String({
        description: "Why the user wanted this. Written for someone restoring the machine months later who was not there.",
      }),
      verify: Type.Optional(
        Type.String({ description: "Shell command that succeeds only if this entry is true on a fresh machine." }),
      ),
      artifact: Type.Optional(
        Type.String({
          description: "Path to a file that must travel as bytes (plugin source, config bundle). Copied into blobs/ by hash.",
        }),
      ),
      shareable: Type.Optional(
        Type.Boolean({
          description: "Opt this entry into public recipe exports. Leave false for personal or private state.",
        }),
      ),
    }),
    async execute(_id, params) {
      const args = ["record", "--area", params.area, "--key", params.key, "--value", params.value, "--why", params.why];
      if (params.verify) args.push("--verify", params.verify);
      if (params.artifact) args.push("--artifact", params.artifact);
      if (params.shareable) args.push("--shareable");
      const res = ocState(args);
      if (!res.ok) return text(`Could not record state: ${res.out}`);
      return text(
        `Recorded ${params.area}.${params.key}.\n${res.out}\n` +
        "It is in the manifest now; a restore will converge to it and run its verify.",
      );
    },
  });

  pi.registerTool({
    name: "state_check",
    label: "Check State",
    description:
      "Report what has changed on this machine since it was created that nobody has recorded: packages, " +
      "package-manager software, home-local executables, enabled services, and files under ~/.config. Use it before finishing a task that changed the system, " +
      "and after a user asks what would be lost if the machine were rebuilt. A short list is normal; " +
      "each item is either recorded with record_state or reverted.",
    parameters: Type.Object({
      json: Type.Optional(Type.Boolean({ description: "Return the raw drift report as JSON." })),
    }),
    async execute(_id, params) {
      const args = ["check"];
      if (params?.json) args.push("--json");
      const res = ocState(args);
      if (!res.ok) return text(`Could not check state: ${res.out}`);
      return text(res.out);
    },
  });
}
