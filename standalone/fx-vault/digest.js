/**
 * What an approval actually authorizes.
 *
 * An approval is worth nothing if the thing you approve is a sentence the agent
 * wrote. "Check the weather" is cheap to say yes to; the effect that follows it is
 * whatever the agent intends. So the approval binds a digest over the *fields of the
 * intended action*, computed here, by the broker, from what the guest sent — never
 * taken from a value the guest supplies.
 *
 * Two properties do the work:
 *
 *   Origin. A credential fill is for a scheme and host, or for nothing. Without it,
 *   a logged-in browser pointed at app.pandastack.io.evil.example gets the password
 *   typed into it, and no agent compromise is required at all.
 *
 *   argv, in order. Order matters in a command line, so the digest must not
 *   normalise it away.
 */

const crypto = require("node:crypto");

/** The exact bytes that were approved. Kept minimal: anything extra is a mismatch. */
function canonical({ account, origin, effect }) {
  const tool = effect && typeof effect.tool === "string" ? effect.tool : "";
  const argv = effect && Array.isArray(effect.argv) ? effect.argv.map(String) : [];
  return JSON.stringify({ account: String(account || ""), origin: String(origin || ""), tool, argv });
}

function effectDigest(fields) {
  const body = canonical(fields);
  return `sha256:${crypto.createHash("sha256").update(body).digest("hex")}`;
}

/** Constant-time comparison of two digests, tolerant of length mismatch. */
function sameDigest(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** A short, human-readable confirmation for the phone: the first 8 hex of the body. */
function shortDigest(digest) {
  return String(digest || "").replace(/^sha256:/, "").slice(0, 12);
}

/**
 * An origin is scheme + host (+ port). Anything else — a path, a query, an empty
 * string pretending to be a site — is refused rather than guessed at.
 */
function normaliseOrigin(value) {
  if (value === undefined || value === null || value === "") return null;
  let url;
  try {
    url = new URL(String(value));
  } catch (_) {
    return { error: `origin is not a URL: ${value}` };
  }
  if (!/^https?:$/.test(url.protocol)) return { error: `origin must be http(s): ${value}` };
  if (url.pathname !== "/" || url.search || url.hash) {
    return { error: `origin must be scheme and host only: ${value}` };
  }
  return { origin: url.origin };
}

module.exports = { canonical, effectDigest, sameDigest, shortDigest, normaliseOrigin };
