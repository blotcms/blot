// Every client Blot has code for, whether or not this environment configures
// it (the registry in index.js holds only the configured ones). Kept free of
// requires so the blog model can validate against it. index.js asserts that
// each client it registers is listed here.
module.exports = [
  "dropbox",
  "git",
  "github",
  "google-drive",
  "icloud",
  "local",
  "onedrive",
];
