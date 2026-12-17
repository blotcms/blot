const ensure = require("../../../helper/ensure");
const url = require("url");
const net = require("net");
const HOST =
  /^(([a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9])\.)*([A-Za-z0-9]|[A-Za-z0-9][A-Za-z0-9-]*[A-Za-z0-9])$/;

const INVALID = "Please enter a valid hostname";
const IN_USE = "That domain was already in use.";
const SUBDOMAIN =
  "Do not enter a Blot subdomain. This is for custom domains only.";
const TOO_LONG = "Please choose a domain shorter than 70 letters.";

const config = require("../../../config");

// Resolves to the valid domain. Rejects with a message (a string) or an Error.
module.exports = async function validateDomain(blogID, domain) {
  const get = require("../get");

  try {
    ensure(blogID, "string").and(domain, "string");

    domain = domain.replace(" ", "");
    domain = domain.trim();
    domain = domain.toLowerCase();

    if (!domain) return "";

    // http://google.com -> google.com
    if (domain.indexOf("://") > -1) domain = url.parse(domain).hostname;

    if (!domain) throw INVALID;

    // domainToASCII quietly drops a path, query or port; a domain has none
    if (/[/?#%@:\\]/.test(domain)) throw INVALID;

    // mañana.com -> xn--maana-pta.com ("" when invalid, which HOST rejects)
    domain = url.domainToASCII(domain);
  } catch (e) {
    throw INVALID;
  }

  // An IP address matches HOST but can never pass the DNS check
  if (!HOST.test(domain) || net.isIP(domain)) {
    throw INVALID;
  }

  // Blot's host and its subdomains, not myblot.im
  if (domain === config.host || domain.endsWith("." + config.host)) {
    throw SUBDOMAIN;
  }

  if (domain.length > 70) {
    throw new Error(TOO_LONG);
  }

  // A failed lookup is treated as the domain being free, as it was
  let blog;
  try {
    blog = await get({ domain: domain });
  } catch (err) {}

  if (blog && blog.id && blog.id !== blogID) {
    throw IN_USE;
  }

  return domain;
};
