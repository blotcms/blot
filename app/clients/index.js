let client;
const config = require("../config");
const ensure = require("../helper/ensure");
const names = require("./names");

// Register new clients here
const clients = {
  git: require("./git"),
};

// If we have specified the required
// configuration to run the Dropbox app
if (
  config.dropbox.app.key &&
  config.dropbox.app.secret &&
  config.dropbox.full.key &&
  config.dropbox.full.secret
) {
  clients.dropbox = require("./dropbox");
}

// OneDrive needs its app's credentials and is hidden until the launch switch
// (BLOT_ONEDRIVE_ENABLED) is on, except in development
if (
  config.onedrive &&
  config.onedrive.client_id &&
  config.onedrive.client_secret &&
  (config.onedrive.enabled || config.environment === "development")
) {
  clients.onedrive = require("./onedrive");
}

// If we have the require creds to run
// the google drive app
if (config.google_drive.service_accounts.length) {
  clients["google-drive"] = require("./google-drive");
}

// If we have the required creds to run the iCloud integration
if (config.icloud.server_address) {
  clients["icloud"] = require("./icloud");
}

// If the GitHub App's credentials are all set
if (
  config.github.app_id &&
  config.github.app_slug &&
  config.github.client_id &&
  config.github.client_secret &&
  config.github.private_key &&
  config.github.webhook_secret
) {
  clients.github = require("./github");
}

// Demo local client
if (config.environment === "development") {
  clients.local = require("./local");
}

// Verify that each client has the correct
// signature before exposing them to Blot.
for (const i in clients) {
  client = clients[i];

  // Keep clients/names.js, which the blog model validates against, complete
  if (!names.includes(i)) throw new Error("Add " + i + " to clients/names.js");

  // Required properties
  ensure(client.display_name, "string");
  ensure(client.description, "string");
  ensure(client.disconnect, "function");
  ensure(client.remove, "function");
  ensure(client.write, "function");

  if (client.site_routes) ensure(client.site_routes, "function");
  if (client.dashboard_routes) ensure(client.dashboard_routes, "function");
  if (client.getHealth) ensure(client.getHealth, "function");
  if (client.writeMany) ensure(client.writeMany, "function");

  // This is used as an identifier in the DB
  // e.g. a blog's client will be set to this value
  client.name = i;
}

module.exports = clients;
