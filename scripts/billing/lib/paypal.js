// A small PayPal client for the price scripts. Talks to the sandbox unless
// told live, and checks the host before every write.
const fetch = require("node-fetch");

const HOSTS = {
  sandbox: "https://api.sandbox.paypal.com",
  live: "https://api.paypal.com",
};

function createClient({ clientId, secret, environment }) {
  const base = HOSTS[environment];

  if (!base) throw new Error("Unknown PayPal environment " + environment);
  if (!clientId || !secret)
    throw new Error("Set BLOT_PAYPAL_CLIENT_ID and BLOT_PAYPAL_SECRET");

  let token;

  async function getToken() {
    if (token) return token;

    const response = await fetch(base + "/v1/oauth2/token", {
      method: "POST",
      headers: {
        Authorization:
          "Basic " + Buffer.from(clientId + ":" + secret).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
    });

    if (!response.ok)
      throw new Error("PayPal token request failed: " + response.status);

    token = (await response.json()).access_token;
    return token;
  }

  async function request(method, path, body, headers = {}) {
    // Writes go to the environment we were told, never another
    if (method !== "GET" && !(base + path).startsWith(HOSTS[environment] + "/"))
      throw new Error("Refusing to write outside " + HOSTS[environment]);

    const response = await fetch(base + path, {
      method,
      headers: Object.assign(
        {
          Authorization: "Bearer " + (await getToken()),
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        headers
      ),
      body: body ? JSON.stringify(body) : undefined,
    });

    if (response.status === 404) return null;

    const text = await response.text();
    const json = text ? JSON.parse(text) : {};

    if (!response.ok) {
      const details = (json.details || [])
        .map((detail) => detail.issue + " " + (detail.field || ""))
        .join("; ");
      throw new Error(
        "PayPal " +
          method +
          " " +
          path +
          ": " +
          response.status +
          " " +
          (json.message || json.name || "") +
          (details ? " (" + details + ")" : "")
      );
    }

    return json;
  }

  return {
    environment,
    base,

    getProduct(id) {
      return request("GET", "/v1/catalogs/products/" + encodeURIComponent(id));
    },

    createProduct(body) {
      return request("POST", "/v1/catalogs/products", body, {
        "PayPal-Request-Id": "blot-product-" + body.id,
      });
    },

    // Every plan, with its billing cycles. The list leaves them out, so each
    // plan is fetched (live has a handful).
    async plans() {
      const summaries = [];
      for (let page = 1; ; page++) {
        const result = await request(
          "GET",
          "/v1/billing/plans?page_size=20&total_required=true&page=" + page
        );
        const batch = (result && result.plans) || [];
        summaries.push(...batch);
        if (!result || page >= (result.total_pages || 1) || !batch.length)
          break;
      }

      const plans = [];
      for (const summary of summaries) {
        const plan = await request(
          "GET",
          "/v1/billing/plans/" + encodeURIComponent(summary.id)
        );
        if (plan) plans.push(plan);
      }
      return plans;
    },

    createPlan(body, requestId) {
      return request("POST", "/v1/billing/plans", body, {
        "PayPal-Request-Id": requestId,
        Prefer: "return=representation",
      });
    },
  };
}

module.exports = { createClient, HOSTS };
