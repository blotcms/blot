const crypto = require("crypto");
const client = require("../client");
const key = require("./key");

// A template's preview is at preview-of-<name>-on-<handle>.<host>, or
// preview-of-my-<name>-on-<handle>.<host> for a site's own template. DNS
// allows 63 characters before the first dot, which a long template name on a
// site with a long handle goes over, as does any name in Chinese, say, since
// each byte is spelled out in its slug (percente7-percenta9-...).
const MAX_LABEL = 63;
const SHORT_NAME = /^short-[0-9a-f]{12}$/;

function shortName(slug) {
  const hash = crypto.createHash("sha256").update(slug).digest("hex");
  return "short-" + hash.slice(0, 12);
}

// The part of the preview's host before the first dot
function previewSubdomain(templateID, handle) {
  const separator = templateID.indexOf(":");
  const slug = templateID.slice(separator + 1);
  const prefix =
    templateID.slice(0, separator) === "SITE"
      ? "preview-of-"
      : "preview-of-my-";

  const subdomain = `${prefix}${slug}-on-${handle}`;

  if (subdomain.length <= MAX_LABEL) return subdomain;

  return `${prefix}${shortName(slug)}-on-${handle}`;
}

// Resolves to the ID of the template a preview host names. Only a short name
// needs the owner's templates looked up.
async function resolvePreviewName(templateID) {
  const [owner, name] = templateID.split(":");

  if (!SHORT_NAME.test(name)) return templateID;

  const ids = await client.sMembers(key.blogTemplates(owner));
  const match = ids.find(
    (id) => shortName(id.slice(id.indexOf(":") + 1)) === name
  );

  return match || templateID;
}

module.exports = { previewSubdomain, resolvePreviewName };
