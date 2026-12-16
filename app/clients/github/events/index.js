const clfdate = require("../../../helper/clfdate");

// Hands each webhook delivery from GitHub to the handler for its event, once
// routes/site.js has checked its signature and answered GitHub. One handler
// per event the App subscribes to (or receives regardless, like
// installation). For now they only log a line; later steps of #3354 sync
// pushes and react to changes on GitHub.
//
// dispatch() never rejects: a handler's error is logged, so it can't crash
// the process or reach GitHub. It resolves to what the handler returns: for
// a push, { synced }, which resolves once the syncs the push started have
// finished.

const handlers = {
  push: require("./push"),
  installation: require("./installation"),
  installation_repositories: require("./installation_repositories"),
  repository: require("./repository"),
  github_app_authorization: require("./github_app_authorization"),
};

async function dispatch({ event, delivery, payload }) {
  try {
    if (event === "ping") {
      console.log(clfdate(), "GitHub: ping", delivery);
      return;
    }

    const handler = handlers[event];
    if (!handler) return;

    return await handler(payload || {}, { delivery });
  } catch (err) {
    console.error(
      clfdate(),
      "GitHub: error handling",
      event,
      "delivery",
      delivery,
      err && err.message
    );
  }
}

module.exports = { dispatch, handlers };
