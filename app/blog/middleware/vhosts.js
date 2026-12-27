const Blog = require("../../models/blog");
const config = require("../../config");
const logContext = require("../../helper/logContext");
const { getBlog, resolvePreviewName } = require("../lib/models");
const fromCloudflare = require("../lib/fromCloudflare");
const password = require("./password");
const cdnSpike = require("../../helper/cdnSpike");

module.exports = async function vhosts(req, res, next) {
  req.log("Loading blog");

  let identifier, redirect, previewTemplate, err;
  const host = req.get("host");

  // We have a special case for Cloudflare
  // because some of their SSL settings insist on fetching
  // from the origin server (in this case Blot) over HTTP
  // which causes a redirect loop when we try to redirect
  // to HTTPS. This is a workaround.
  const cloudflare = fromCloudflare(req);

  // The request is missing a host header
  if (!host) {
    err = new Error("No blog");
    err.code = "ENOENT";
    return next(err);
  }

  // Cache the original host for use in templates
  // this should be req.locals.originalHost
  req.originalHost = host;

  const handle = extractHandle(host);

  if (handle) {
    identifier = { handle: handle };
  } else {
    // strip port if present, this is required by test suite
    // and is a good idea in general
    const domain = (
      host.indexOf(":") > -1 ? host.split(":")[0] : host
    ).toLowerCase();
    identifier = { domain };
  }

  try {
    let blog = await getBlog(identifier);

    if (!blog || blog.isDisabled || blog.isUnpaid) {
      err = new Error("No blog");
      err.code = "ENOENT";
      return next(err);
    }

    previewTemplate = extractPreviewTemplate(host, blog.id);

    // A long name has a short stand-in (models/template/previewName.js)
    if (previewTemplate)
      previewTemplate = await resolvePreviewName(previewTemplate);

    // Probably a www -> apex redirect
    if (identifier.domain && blog.domain !== identifier.domain)
      redirect = req.protocol + "://" + blog.domain + req.originalUrl;

    // Only <handle>.<host> and the preview-of-...-on-<handle> hosts serve a
    // site. Any other subdomain that ends in the handle (x.<handle>.<host>,
    // x-<handle>.<host>) would be cached by the proxy under a host that
    // blog.flushCache never purges, so a copy kept there could outlive a
    // change such as turning on password protection.
    // The CDN prototype's origin-only host (#3259) serves a site the CDN
    // serves, as if it were on the host readers use
    const cdnOrigin = await cdnSpike.originSite(host, blog);

    if (identifier.handle && !cdnOrigin)
      redirect = canonical(req, host, blog, previewTemplate) || redirect;

    // Redirect old handle
    if (!redirect && identifier.handle && blog.handle !== identifier.handle)
      redirect =
        req.protocol +
        "://" +
        blog.handle +
        "." +
        config.host +
        req.originalUrl;

    // Redirect Blot subdomain to custom domain we use
    // 302 temporary since the domain might break in future
    if (
      identifier.handle &&
      blog.domain &&
      blog.redirectSubdomain &&
      !previewTemplate &&
      !cdnOrigin
    )
      return res.redirect(
        302,
        req.protocol + "://" + blog.domain + req.originalUrl
      );

    // Redirect HTTP to HTTPS. Preview subdomains are not currently
    // available over HTTPS but when they are, remove this.
    if (
      blog.forceSSL &&
      req.protocol === "http" &&
      !previewTemplate &&
      cloudflare === false
    )
      redirect = "https://" + host + req.originalUrl;

    // Note: Express's res.redirect(url) hard-codes 302 regardless of any
    // prior res.status() call - the status must be passed to redirect()
    // itself to actually send a permanent redirect.
    if (redirect) return res.redirect(301, redirect);

    // Retrieve the name of the template from the host
    // If the request came from a preview domain
    // e.g preview.original.david.blot.im
    if (previewTemplate) {
      // Necessary to allow the template editor to embed the page
      res.removeHeader("X-Frame-Options");
      res.removeHeader("Content-Security-Policy");

      req.preview = true;
      res.set("Cache-Control", "no-cache");

      // construct the template ID
      blog.template = previewTemplate;
    } else {
      req.preview = false;
    }

    // Load in pretty and shit...
    blog = Blog.extend(blog);

    blog.locals = blog.locals || {};

    // Store the original request's url so templates {{blogURL}}
    // The CDN fetches pages on the origin-only host, which render as if they
    // were on the host readers use
    if (cdnOrigin) {
      req.originalHost = cdnOrigin.host;
      req.cdnSpikeOrigin = true;
    }

    blog.locals.blogURL = req.protocol + "://" + req.originalHost;
    blog.locals.siteURL = blog.locals.blogURL;

    // Store the blog's info so routes can access it
    req.blog = blog;
    logContext.set({ blog: blog.id });

    req.log("loaded blog");

    // A password protected site (#3207). A public one has no accessVersion
    // and pays for nothing but this check.
    if (blog.accessVersion) return password(req, res, next);

    return next();
  } catch (error) {
    return next(error);
  }
};

function isSubdomain(host) {
  return (
    host.slice(-config.host.length) === config.host &&
    host.slice(0, -config.host.length).length > 1
  );
}

// The address a request on a Blot subdomain should move to, or undefined if
// it is already on one that serves the site. Old-style previews
// (preview.<template>.<handle>.<host>) move to the preview-of host, which the
// proxy never caches.
function canonical(req, host, blog, previewTemplate) {
  const sub = host.toLowerCase().slice(0, -config.host.length - 1);

  if (sub === blog.handle) return;

  if (sub.indexOf(".") === -1 && sub.indexOf("preview-of-") === 0) return;

  let target = blog.handle;

  if (previewTemplate) {
    const index = previewTemplate.indexOf(":");
    const owner = previewTemplate.slice(0, index);
    const name = previewTemplate.slice(index + 1);

    target =
      "preview-of-" +
      (owner === "SITE" ? "" : "my-") +
      name +
      "-on-" +
      blog.handle;
  }

  return req.protocol + "://" + target + "." + config.host + req.originalUrl;
}

function extractHandle(host) {
  if (!isSubdomain(host, config.host)) return false;

  let handle = host
    .slice(0, -config.host.length - 1)
    .split(".")
    .pop();

  // Follows the new convention for preview subdomains, e.g.
  // preview-of-$template-on-$handle.$host e.g.
  // preview-of-diary-on-news.blot.im
  if (handle.indexOf("-") > -1) handle = handle.split("-").pop();

  return handle;
}

// The template's name can contain -on- too ("Notes on design"), and the site's
// handle can't, so the last one is the separator
function beforeHandle(name) {
  const end = name.lastIndexOf("-on-");
  return end === -1 ? name : name.slice(0, end);
}

function extractPreviewTemplate(host, blogID) {
  if (!isSubdomain(host, config.host)) return false;

  const subdomains = host.slice(0, -config.host.length - 1).split(".");
  const handle = subdomains.pop();
  const prefix = subdomains.shift();

  // Follows the new convention for preview subdomains, e.g.
  // preview-of-$template-on-$handle.$host e.g.
  // preview-of-diary-on-news.blot.im
  if (handle.indexOf("-") > -1 && handle.indexOf("preview-of-") === 0) {
    let owner;
    let templateName;

    if (handle.indexOf("preview-of-my-") === 0) {
      owner = blogID;
      templateName = beforeHandle(handle.slice("preview-of-my-".length));
    } else {
      templateName = beforeHandle(handle.slice("preview-of-".length));
      owner = "SITE";
    }

    return `${owner}:${templateName}`;
  }

  if (!subdomains || !subdomains.length || prefix !== "preview") return false;

  const name = subdomains.pop();
  const isBlots = !subdomains.pop();

  if (host === handle + "." + config.host) return false;

  const owner = isBlots ? "SITE" : blogID;

  return owner + ":" + name;
}

// for testing in tests/vhosts.js
module.exports.extractHandle = extractHandle;
module.exports.extractPreviewTemplate = extractPreviewTemplate;
module.exports.isSubdomain = isSubdomain;
