const config = require("../../../config");
const fetch = require("./fetch");
const { AUTHORITY, SCOPES, GRAPH } = require("./constants");

// Microsoft accepts https://blot.localhost as a redirect, so development
// signs in directly rather than through the webhook relay
function redirectUri() {
  return "https://" + config.host + "/clients/onedrive/authenticate";
}

function authorizeUrl({ redirectUri, state }) {
  const params = new URLSearchParams({
    client_id: config.onedrive.client_id,
    response_type: "code",
    redirect_uri: redirectUri,
    response_mode: "query",
    scope: SCOPES,
    state,
    prompt: "select_account",
  });

  return AUTHORITY + "/authorize?" + params.toString();
}

async function requestToken(params) {
  const res = await fetch(AUTHORITY + "/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: config.onedrive.client_id,
      client_secret: config.onedrive.client_secret,
      scope: SCOPES,
      ...params,
    }).toString(),
  });

  let body = null;

  try {
    body = await res.json();
  } catch (e) {
    // Not JSON: handled below by the status
  }

  if (!res.ok || !body || !body.access_token) {
    // e.g. "invalid_grant" when the refresh token expired or was revoked
    const err = new Error(
      "OneDrive token request failed: " +
        ((body && (body.error_description || body.error)) || res.status)
    );
    err.status = res.status;
    err.code = body && body.error;
    throw err;
  }

  return {
    access_token: body.access_token,
    refresh_token: body.refresh_token,
    expires_in: body.expires_in,
  };
}

function exchangeCode({ code, redirectUri }) {
  return requestToken({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
  });
}

// Microsoft rotates the refresh token on every use: store the one returned
function refresh(refreshToken) {
  return requestToken({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });
}

// Who signed in: { account_id, email, name }. Used by setup, before the site
// has an account row to build a Graph client from.
async function getProfile(accessToken) {
  const res = await fetch(GRAPH + "/me", {
    headers: { Authorization: "Bearer " + accessToken },
  });

  let body = null;

  try {
    body = await res.json();
  } catch (e) {
    // Not JSON: handled below by the status
  }

  if (!res.ok || !body || !body.id) {
    const err = new Error("OneDrive profile request failed: " + res.status);
    err.status = res.status;
    err.code = body && body.error && body.error.code;
    throw err;
  }

  return {
    account_id: body.id,
    email: body.mail || body.userPrincipalName || "",
    name: body.displayName || "",
  };
}

module.exports = {
  redirectUri,
  authorizeUrl,
  exchangeCode,
  refresh,
  getProfile,
};
