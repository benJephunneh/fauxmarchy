const {
  currentState,
  ensureBaseline,
  buildInventory,
  computeDrift,
  record,
} = require("../../state/oc-state");

/**
 * The manifest, over HTTP, for the CLI and the UI. The agent writes to the same
 * journal through the `record_state` tool in the guest; both go through
 * oc-state.js, so the report and the record cannot disagree.
 */
function registerStateRoutes(app) {
  app.get("/api/v1/state", (_req, res) => {
    try {
      const { baseline, captured, stale } = ensureBaseline(false);
      const drift = computeDrift(baseline, buildInventory());
      res.json({
        state: currentState(),
        drift,
        baseline: { taken_at: baseline.taken_at, image: baseline.image, captured_now: captured, stale: Boolean(stale) },
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/v1/state", (req, res) => {
    try {
      const body = req.body || {};
      const event = record({
        area: body.area,
        key: body.key,
        value: body.value,
        why: body.why,
        verify: body.verify,
        artifact: body.artifact,
        writer: body.writer || "service",
        shareable: body.shareable === true,
        recipe_id: body.recipe_id || null,
      });
      res.json({ ok: true, event, state: currentState() });
    } catch (err) {
      // A refusal is a 400 with the reason: "needs a why" and "looks like a
      // credential" are answers, not failures of the server.
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/v1/state/baseline", (req, res) => {
    try {
      res.json(ensureBaseline(Boolean((req.body || {}).force)));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
}

module.exports = { registerStateRoutes };
