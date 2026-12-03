// A small Stripe client for the price scripts, separate from the app's
// clients and pinned to its own API version, so the scripts can manage
// Prices (which the app's stripe-node 6 has no resource for) whatever API
// version the app uses.
//
// The key comes from BLOT_STRIPE_PRICES_SECRET (a restricted key with write
// access to products and prices, and read access to subscriptions), falling
// back to BLOT_STRIPE_SECRET.
const fetch = require("node-fetch");

const API_VERSION = "2026-08-26.dahlia";
const API_BASE = "https://api.stripe.com/v1";

// Stripe's form encoding: { a: { b: 1 }, c: [x] } -> a[b]=1&c[0]=x
function encode(params, prefix, pairs = []) {
  for (const [key, value] of Object.entries(params || {})) {
    if (value === undefined || value === null) continue;
    const name = prefix ? prefix + "[" + key + "]" : key;

    if (Array.isArray(value)) {
      value.forEach((item, i) => {
        if (item !== null && typeof item === "object")
          encode(item, name + "[" + i + "]", pairs);
        else pairs.push([name + "[" + i + "]", String(item)]);
      });
    } else if (typeof value === "object") {
      encode(value, name, pairs);
    } else {
      pairs.push([name, String(value)]);
    }
  }
  return pairs;
}

function toQuery(params) {
  return encode(params)
    .map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(v))
    .join("&");
}

function keyFromEnv(env = process.env) {
  const key = env.BLOT_STRIPE_PRICES_SECRET || env.BLOT_STRIPE_SECRET;
  if (!key)
    throw new Error(
      "Set BLOT_STRIPE_PRICES_SECRET (or BLOT_STRIPE_SECRET) to a Stripe key"
    );
  return key;
}

// "live" for a live key, "test" for a test or sandbox key
function modeOf(key) {
  if (/^(sk|rk)_live_/.test(key)) return "live";
  if (/^(sk|rk)_test_/.test(key)) return "test";
  throw new Error("That doesn't look like a Stripe secret or restricted key");
}

function createClient(key) {
  const mode = modeOf(key);

  // Every object Stripe returns says whether it is live: refuse anything
  // that disagrees with the key
  function checkMode(body) {
    const objects = Array.isArray(body && body.data) ? body.data : [body];
    for (const object of objects) {
      if (
        object &&
        typeof object.livemode === "boolean" &&
        object.livemode !== (mode === "live")
      )
        throw new Error(
          "Stripe returned a " +
            (object.livemode ? "live" : "test") +
            " object to a " +
            mode +
            " key"
        );
    }
  }

  async function request(method, path, params, options = {}) {
    const query = params && method === "GET" ? "?" + toQuery(params) : "";
    const headers = {
      Authorization: "Bearer " + key,
      "Stripe-Version": API_VERSION,
    };

    if (method !== "GET") {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      if (options.idempotencyKey)
        headers["Idempotency-Key"] = options.idempotencyKey;
    }

    const response = await fetch(API_BASE + path + query, {
      method,
      headers,
      body: method === "GET" ? undefined : toQuery(params),
    });

    const body = await response.json();

    if (!response.ok) {
      const error = new Error(
        "Stripe " +
          method +
          " " +
          path +
          ": " +
          ((body.error && body.error.message) || response.status)
      );
      error.status = response.status;
      error.code = body.error && body.error.code;
      throw error;
    }

    checkMode(body);
    return body;
  }

  // Every item of a list, following has_more
  async function list(path, params = {}) {
    const items = [];
    let starting_after;

    do {
      const page = await request(
        "GET",
        path,
        Object.assign({}, params, { limit: 100, starting_after })
      );
      items.push(...page.data);
      starting_after = page.has_more
        ? page.data[page.data.length - 1].id
        : null;
    } while (starting_after);

    return items;
  }

  return {
    mode,
    apiVersion: API_VERSION,

    async getProduct(id) {
      try {
        return await request("GET", "/products/" + encodeURIComponent(id));
      } catch (err) {
        if (err.code === "resource_missing") return null;
        throw err;
      }
    },

    createProduct(params) {
      return request("POST", "/products", params, {
        idempotencyKey: "blot-product-" + params.id,
      });
    },

    // The active Prices holding these lookup keys, by key, with
    // currency_options expanded
    async pricesByLookupKey(lookupKeys) {
      const prices = await list("/prices", {
        lookup_keys: lookupKeys,
        expand: ["data.currency_options"],
      });
      const byKey = {};
      for (const key of lookupKeys)
        byKey[key] = prices.find((price) => price.lookup_key === key) || null;
      return byKey;
    },

    createPrice(params) {
      return request("POST", "/prices", params);
    },

    // Every subscription, ended ones included (countStripe skips those)
    subscriptions() {
      return list("/subscriptions", { status: "all" });
    },
  };
}

module.exports = { createClient, keyFromEnv, modeOf, toQuery, API_VERSION };
