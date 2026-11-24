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

function describe(req) {
  const argv = (req.effect && req.effect.argv) || [];
  return [
    `Account: ${req.account}`,
    req.origin ? `Origin: ${req.origin}` : "Origin: unbound",
    `Effect: ${req.effect.tool} ${argv.join(" ")}`.trim(),
    `Digest: ${String(req.digest).replace(/^sha256:/, "").slice(0, 12)}`,
    "",
    // The agent's own words last, and labelled: they are context, not the decision.
    `It says: ${req.reason}`,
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

  return {
    /** Publish the question. Called by the broker as onRequest. */
    async notify(req) {
      const code = req.code;
      if (!code) throw new Error("no answer code on the request");
      await doPublish({
        title: `Fauxmarchy: ${req.account}`,
        message: describe(req),
        priority: 4,
        tags: ["key"],
        actions: [
          actionButton({ baseUrl: base, replyTopic, verb: "approve", id: req.id, code, token: actionToken }),
          actionButton({ baseUrl: base, replyTopic, verb: "deny", id: req.id, code, token: actionToken }),
        ],
      });
      log(`[vault:ntfy] asked about ${req.account} (${req.id})`);
    },

    /** One polling pass. Exposed so tests (and `fx-vault watch`) can drive it. */
    async tick(broker) {
      const messages = await doPoll(since);
      for (const msg of messages) {
        if (seen.has(msg.at + msg.text)) continue;
        seen.add(msg.at + msg.text);
        if (msg.at > since) since = msg.at;
        const m = msg.text.trim().match(/^(approve|deny)\s+([a-f0-9]{6,32})\s+([a-f0-9]{6,32})$/i);
        if (!m) {
          log(`[vault:ntfy] ignoring an answer it does not understand: ${msg.text.slice(0, 40)}`);
          continue;
        }
        const [, verb, id, code] = m;
        const expected = broker.codeFor(id);
        if (!expected || expected !== code) {
          log(`[vault:ntfy] answer for ${id} carried the wrong code — ignored`);
          continue;
        }
        const out = broker.decide({ id, approve: verb.toLowerCase() === "approve", by: "ntfy" });
        log(`[vault:ntfy] ${verb} ${id} → ${out.status === 200 ? out.body.state : out.error}`);
      }
      return { since };
    },

    start(broker) {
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
