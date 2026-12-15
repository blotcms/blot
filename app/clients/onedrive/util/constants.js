module.exports = {
  SCOPES: "Files.ReadWrite.AppFolder offline_access User.Read",
  AUTHORITY: "https://login.microsoftonline.com/consumers/oauth2/v2.0",
  GRAPH: "https://graph.microsoft.com/v1.0",

  // Larger files get a placeholder instead of a download (as in Dropbox)
  MAX_FILE_SIZE: 100 * 1024 * 1024,

  MAX_CONCURRENT_DOWNLOADS: 4,

  // Driveitem subscriptions last at most 42,300 minutes
  SUBSCRIPTION_MINUTES: 42000,
  RENEW_WITHIN_MS: 3 * 24 * 60 * 60 * 1000,
};
