// Type for each LINK
const LINK = {
  id: "string",
  metadata: "object",
  label: "string",
  url: "string",
};

const PERMALINK = { format: "string", custom: "string", isCustom: "boolean" };

const STATUS = { syncID: "string", message: "string", datestamp: "number" };

const FLAGS = {
  google_drive_beta: "boolean",
};

// KEY, TYPE, WRITE?, PUBLIC?
const DECLARATION = {
  id: ["string", false, false],
  owner: ["string", false, false],
  handle: ["string", true, true],
  client: ["string", true, false],
  status: [STATUS, true, true],
  title: ["string", true, true],
  avatar: ["string", true, true],
  template: ["string", true, false],
  domain: ["string", true, true],
  forceSSL: ["boolean", true, false],
  redirectSubdomain: ["boolean", true, false],
  isDisabled: ["boolean", true, false],
  timeZone: ["string", true, true],
  plugins: ["object", true, true],
  permalink: [PERMALINK, true, true],
  menu: [[LINK], true, true],
  dateFormat: ["string", true, true],
  cacheID: ["number", false, true],

  // Flags
  flags: [FLAGS, true, false],
  roundAvatar: ["boolean", true, true],
  // Whether the maintainer may feature the site's posts on blot.im/discover
  includeInDiscover: ["boolean", true, false],
  // Empty while the site is public. While it is password protected, a
  // random string which changes with the password (see password.js)
  accessVersion: ["string", true, false],
  imageExif: ["string", true, true],
  converters: ["object", true, true],
};

const MODEL = { TYPE: {}, PUBLIC: [], WRITEABLE: [] };

for (const i in DECLARATION) MODEL.TYPE[i] = DECLARATION[i][0];

for (const i in DECLARATION) if (DECLARATION[i][1]) MODEL.WRITEABLE.push(i);

for (const i in DECLARATION) if (DECLARATION[i][2]) MODEL.PUBLIC.push(i);

module.exports = MODEL;
