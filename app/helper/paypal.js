const config = require("../config");

const TIMEOUT_MS = 15000;

// Calls PayPal's REST API with the app's credentials. Resolves to
// { status, body } with body parsed when PayPal sent JSON; rejects only when
// PayPal can't be reached, so callers decide what each status means. headers
// adds to the usual ones, as PayPal-Request-Id for an idempotent call.
async function request(method, path, body, headers) {
  const controller = new AbortController();
  const timer = setTimeout(function () {
    controller.abort();
  }, TIMEOUT_MS);

  try {
    const response = await fetch(config.paypal.api_base + path, {
      method: method,
      signal: controller.signal,
      headers: Object.assign(
        {
          "Content-Type": "application/json",
          "Accept-Language": "en_US",
          Authorization:
            "Basic " +
            Buffer.from(
              config.paypal.client_id + ":" + config.paypal.secret
            ).toString("base64"),
        },
        headers
      ),
      body: body ? JSON.stringify(body) : undefined,
    });

    const text = await response.text();
    let parsed = null;

    try {
      parsed = text ? JSON.parse(text) : null;
    } catch (err) {
      parsed = null;
    }

    return { status: response.status, body: parsed };
  } finally {
    clearTimeout(timer);
  }
}

// PayPal leaves last_failed_payment out of a subscription unless asked, and
// the overdue rules need it (models/user/subscriptionLifecycle)
const LOOKUP_QUERY = "?fields=last_failed_payment";

// A subscription's path, or with action one of its endpoints. The
// subscription itself is looked up with LOOKUP_QUERY.
function subscriptionPath(id, action) {
  return (
    "/v1/billing/subscriptions/" +
    encodeURIComponent(id) +
    (action ? "/" + action : LOOKUP_QUERY)
  );
}

module.exports = {
  request: request,
  subscriptionPath: subscriptionPath,
  LOOKUP_QUERY: LOOKUP_QUERY,
};
