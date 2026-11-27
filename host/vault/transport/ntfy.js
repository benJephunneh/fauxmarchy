/**
 * The phone transport: ntfy as a two-way relay.
 *
 * Nothing is publicly reachable — the broker publishes a question to a topic, and
 * reads answers from a companion reply topic. That is the whole trick: the push
 * service is the return path, so the host needs no inbound port, no tunnel and no
 * dynamic DNS.
 *
 * What an answer has to look like:
 *
 *     approve <request id> <answer code>
 *     deny    <request id> <answer code>
 *
 * The answer code is generated per request by the broker and appears only in the
 * notification, never in anything the guest can read. On a public relay the topic
 * name is the only other secret — which is why self-hosting with authenticated
 * topics is the default advice and `allow_public` has to be chosen explicitly.
 *
 * Replay is not a problem the code solves: a decision only applies to a request in
 * the `pending` state, and ids are fresh each time. A code captured from one
 * notification cannot approve a request that has not existed yet.
 */

const DEFAULTS = { pollSeconds: 3, timeoutSeconds: 10 };

function actionButton({ baseUrl, replyTopic, verb, id, code, token }) {
  return {
    action: "http",
    label: verb === "approve" ? "Approve" : "Deny",
    url: `${baseUrl}/${replyTopic}`,
    method: "POST",
    body: `${verb} ${id} ${code}`,
    ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
    clear: true,
  };
}

/**
 * The trailer is for the phone app, not for the reader: one line, prefixed, at the
 * bottom. It carries what a program needs (ids, the nonce it must seal with, the key
 * to seal to) and nothing a human has to parse.
 */
function trailer(req, publicKey) {
  // `path` is the pass entry name, not a secret; the phone needs it to find the entry
  // without keeping its own copy of the host's account table.
  const fields = { id: req.id, nonce: req.code, account: req.account };
  if (req.passPath) fields.path = req.passPath;
  if (req.origin) fields.origin = req.origin;
  if (req.effect && req.effect.tool) {
    fields.tool = req.effect.tool;
    fields.argv = req.effect.argv || [];
  }
  if (publicKey) fields.to = publicKey;
  return `fx:${JSON.stringify(fields)}`;
}

function describe(req, publicKey) {
  const argv = (req.effect && req.effect.argv) || [];
  return [
    `Account: ${req.account}`,
    req.origin ? `Origin: ${req.origin}` : "Origin: unbound",
    `Effect: ${req.effect.tool} ${argv.join(" ")}`.trim(),
    `Digest: ${String(req.digest).replace(/^sha256:/, "").slice(0, 12)}`,
    "",
    // The agent's own words last, and labelled: they are context, not the decision.
    `It says: ${req.reason}`,
    "",
    trailer(req, publicKey),
  ].join("\n");
}

function createNtfyTransport({
  baseUrl = "https://ntfy.sh",
  topic,
  replyTopic = topic ? `${topic}-reply` : undefined,
  token = null,
  actionToken = null,
  allowPublic = false,
  pollSeconds = DEFAULTS.pollSeconds,
  publish,
  poll,
  log = console.log,
} = {}) {
  const base = String(baseUrl).replace(/\/$/, "");
  if (!topic || !replyTopic) throw new Error("ntfy transport needs a topic and a reply topic");
  if (!token && !allowPublic && /ntfy\.sh/.test(base)) {
    throw new Error(
      "refusing to use the public relay without a token — anyone who can read the topic " +
        "can approve. Set transport.token, or set allow_public to accept the risk.",
    );
  }

  const doPublish =
    publish ||
    (async ({ title, message, priority, tags, actions }) => {
      const res = await fetch(`${base}/${topic}`, {
        method: "POST",
        headers: {
          "Content-Type": "text/plain",
          Title: title,
          Priority: String(priority),
          Tags: tags.join(","),
          Actions: actions.map((a) => `http, ${a.label}, ${a.url}, method=${a.method}, body=${a.body}`).join("; "),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: message,
      });
      if (!res.ok) throw new Error(`ntfy publish failed: ${res.status}`);
    });

  const doPoll =
    poll ||
    (async (sinceMs) => {
      const url = `${base}/${replyTopic}/json?poll=1&since=${Math.floor(sinceMs / 1000)}`;
      const res = await fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
      if (!res.ok) throw new Error(`ntfy poll failed: ${res.status}`);
      const text = await res.text();
      return text
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((m) => m.event === "message")
        .map((m) => ({ at: (m.time || 0) * 1000, text: String(m.message || "") }));
    });

  let timer = null;
  let since = Date.now();
  let seen = new Set();
  let lastBroker = null;

  return {
    /** Publish the question. Called by the broker as onRequest. */
    async notify(req, broker) {
      const code = req.code;
      if (!code) throw new Error("no answer code on the request");
      const live = broker || lastBroker;
      const publicKey = live && typeof live.publicKey === "function" ? live.publicKey() : null;
      const sealedOnly = live && typeof live.acceptsSealedOnly === "function" ? live.acceptsSealedOnly() : false;
      // Deny stays a button: it fails closed, so a relay that forges it only wastes a
      // request. Approve is absent in sealed mode, because a body the relay can write
      // is not an authorization — the sealed box is.
      const deny = actionButton({ baseUrl: base, replyTopic, verb: "deny", id: req.id, code, token: actionToken });
      const actions = sealedOnly
        ? [deny]
        : [actionButton({ baseUrl: base, replyTopic, verb: "approve", id: req.id, code, token: actionToken }), deny];
      await doPublish({
        title: `Fauxmarchy: ${req.account}`,
        message: describe(req, publicKey) + (sealedOnly ? "\n\nApprove from fx-approve on the phone (fingerprint)." : ""),
        priority: 4,
        tags: ["key"],
        actions,
      });
      log(`[vault:ntfy] asked about ${req.account} (${req.id})`);
    },

    /** One polling pass. Exposed so tests (and `fx-vault watch`) can drive it. */
    async tick(broker) {
      lastBroker = broker;
      const messages = await doPoll(since);
      for (const msg of messages) {
        if (seen.has(msg.at + msg.text)) continue;
        seen.add(msg.at + msg.text);
        if (msg.at > since) since = msg.at;
        const out = await broker.acceptAnswer({ text: msg.text, by: "ntfy" });
        const verb = String(msg.text).trim().split(/\s+/)[0];
        const id = String(msg.text).trim().split(/\s+/)[1];
        log(`[vault:ntfy] ${verb} ${id || ""} → ${out.status === 200 ? out.body.state : out.error}`);
      }
      return { since };
    },

    start(broker) {
      lastBroker = broker;
      if (timer) return;
      timer = setInterval(() => {
        this.tick(broker).catch((err) => log(`[vault:ntfy] poll failed: ${err.message}`));
      }, pollSeconds * 1000);
      timer.unref?.();
    },

    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

module.exports = { createNtfyTransport, describe };
