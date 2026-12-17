const express = require("express");
const config = require("../../../config");
const { parse } = require("tldts");
const { domainToASCII } = require("url");
const Blog = require("../../../models/blog");
const moment = require("moment");
const verify = require("./verify");
const identifyNameServers = require("./identifyNameServers");
// triggerAutoSSL() below pokes a user-set hostname; fetch it in the sandbox like
// the other user-controlled URLs. See app/sandbox/README.md.
const sandboxFetch = require("../../../sandbox/fetch");
const cdnSite = require("../../../helper/cdnSpike/site");
const { rateLimit } = require("express-rate-limit");
const Domain = express.Router();

const ip = config.ip;
const ipv6 = config.ipv6;
const host = config.host;

// What the Domain page shows: the custom domain, any pending verification
// problem stored in the session, and the name a CDN site's domain points at.
// Reads the session, the blog and one Redis hash, no DNS.
async function domainLocals(req, res) {
  res.locals.domainBase = res.locals.dashboardBase + "/domain";

  const blogID = req.blog.id;
  const warning =
    req.session[`${blogID}:domainWarning`] ||
    req.session[`${blogID}:domainError`];
  const activeWarning =
    warning &&
    normalizeHostname(warning.hostname) === normalizeHostname(req.blog.domain)
      ? warning
      : undefined;
  const customDomain =
    req.blog.pretty.domain ||
    req.blog.domain ||
    (activeWarning && activeWarning.hostname) ||
    "";
  const { subdomain, domain } = parse(customDomain);

  res.locals.domainSuccess = !!req.blog.domain;
  res.locals.domainWarning = !!activeWarning;
  res.locals.subdomain = subdomain;
  res.locals.apexDomain = domain;
  res.locals.customDomain = customDomain;
  res.locals.host = host;
  res.locals.ip = ip;
  res.locals.ipv6 = ipv6;

  // A site the maintainer has put on its own CDN zone (#3259) has a name
  // under host.blot.im, which its domain points at instead of blot.im. A
  // root domain can only reach it through CNAME flattening or ALIAS, since
  // the zone has no fixed address to give out. The zone serves, and holds a
  // certificate for, only the domain it was set up with, so a site whose
  // domain has changed since points at blot.im until the zone is moved.
  const cdn = await cdnSite.stored(blogID);
  res.locals.cdnTarget =
    cdn && cdn.edge && normalizeHostname(customDomain) === cdn.host
      ? cdn.edge
      : "";
  res.locals.cnameTarget = res.locals.cdnTarget || host;

  if (activeWarning) {
    res.locals.lastChecked = moment(activeWarning.lastChecked).fromNow();
    res.locals.nameservers = activeWarning.nameservers;
    res.locals.recordToRemove = activeWarning.recordToRemove;
    res.locals.revalidation = activeWarning.revalidation;

    const dnsProvider = identifyNameServers(activeWarning.nameservers);

    if (dnsProvider) {
      dnsProvider.is = {};
      dnsProvider.is[dnsProvider.id] = true;
      res.locals.dnsProvider = dnsProvider;
    }

    res.locals.code = {};
    res.locals.code[activeWarning.code] = true;
  }
}

Domain.use(async (req, res, next) => {
  try {
    await domainLocals(req, res);
  } catch (err) {
    return next(err);
  }
  res.locals.breadcrumbs.add("Domain", "domain");
  next();
});

const renderDomain = (edit) => (req, res) => {
  if (edit) res.locals.edit = { [edit]: true };
  res.render("dashboard/site/domain", {
    title: "Domain - " + req.blog.pretty.label,
  });
};

Domain.get("/", renderDomain());
Domain.get("/custom", renderDomain("custom"));
Domain.get("/subdomain", renderDomain("subdomain"));

function normalizeHostname(hostname) {
  if (!hostname) {
    return "";
  }

  const parsed = parse(hostname);
  const normalized = parsed.hostname || hostname;
  const asciiHostname = domainToASCII(normalized) || normalized;

  return asciiHostname.toLowerCase();
}

// Each save looks up DNS and may fetch the domain, so a few a minute per
// account is plenty. The count is per process, which is enough to stop a
// loop of requests.
const saveLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  keyGenerator: (req) => req.user.uid,
  handler: (req, res) =>
    res.message(
      res.locals.domainBase + "/custom",
      new Error("Too many changes to your domain. Please wait a minute.")
    ),
});

Domain.route("/").post(saveLimit, async (req, res) => {
  const blogID = req.blog.id;
  const domainInput =
    typeof req.body.domain === "string" ? req.body.domain : "";
  const parsed = parse(domainInput).hostname;
  // mañana.com -> xn--maana-pta.com, the form Blog.set stores and DNS knows
  const hostname = parsed && (domainToASCII(parsed) || parsed);

  if (req.body.handle) {
    try {
      await updateHandle(blogID, req.body.handle);
      const routeSuffix = res.locals.domainBase.slice(res.locals.base.length);
      return res.message(
        `/sites/${req.body.handle}${routeSuffix}`,
        "Updated subdomain on Blot"
      );
    } catch (e) {
      return res.message(res.locals.domainBase + "/subdomain", e);
    }
  }

  if (!hostname) {
    if (!domainInput || !domainInput.trim()) {
      try {
        await updateDomain(blogID, "");
      } catch (error) {
        return res.message(res.locals.domainBase + "/custom", refusal(error));
      }
      // Clear the domain error from the session
      delete req.session[`${blogID}:domainError`];
      delete req.session[`${blogID}:domainWarning`];
      req.session.save();
      return res.message(res.locals.domainBase, "Domain removed");
    }

    return res.message(
      res.locals.domainBase + "/custom",
      new Error("Please enter a valid domain")
    );
  }

  // Blog.set swaps the former domain's lookup keys for the new one's, and
  // leaves the site as it was when the new domain is refused
  try {
    await updateDomain(blogID, hostname);
  } catch (error) {
    return res.message(res.locals.domainBase + "/custom", refusal(error));
  }

  try {
    const isValid = await verify({
      hostname,
      handle: req.blog.handle,
      ourIP: ip,
      ourIPv6: ipv6,
      ourHost: host,
    });

    if (isValid) {
      // Clear the blog session
      delete req.session[`${blogID}:domainError`];
      delete req.session[`${blogID}:domainWarning`];
      req.session.save();
      triggerAutoSSL(hostname);
      return res.message(res.locals.domainBase, "Domain added");
    } else {
      throw new Error("Domain verification failed.");
    }
  } catch (error) {
    console.log(error);

    // if this is a re-attempt or not
    const previousWarning =
      req.session[`${blogID}:domainWarning`] ||
      req.session[`${blogID}:domainError`];
    const revalidation =
      previousWarning && previousWarning.hostname === hostname;

    // Store warning details in the session
    req.session[`${blogID}:domainWarning`] = {
      hostname,
      code: error.message,
      nameservers: error.nameservers || [],
      recordToRemove: error.recordToRemove || [],
      lastChecked: Date.now(),
      revalidation,
    };
    delete req.session[`${blogID}:domainError`];

    req.session.save();
    triggerAutoSSL(hostname);
    return res.message(
      res.locals.domainBase + "/custom",
      "Domain saved. Verification is still pending."
    );
  }
});

// Blog.set rejects with validate's errors object, whose domain field is a
// message or an Error; res.message shows text only for an Error
function refusal(error) {
  if (error instanceof Error) return error;
  const reason = error && error.domain;
  if (reason instanceof Error) return reason;
  if (typeof reason === "string") return new Error(reason);
  console.error("Domain could not be saved:", error);
  return new Error("Domain could not be saved");
}

const updateDomain = (blogID, domain) => {
  return Blog.set(blogID, {
    domain,
    forceSSL: false,
    redirectSubdomain: !!domain,
  });
};

const updateHandle = async (blogID, handle) => {
  try {
    return await Blog.set(blogID, { handle });
  } catch (errors) {
    if (errors && errors.handle) throw errors.handle;
    throw errors;
  }
};

// The first request for a domain can wait on its certificate being issued, so
// the job's 20s, not the shorter wait of the checks
function triggerAutoSSL(hostname) {
  if (!hostname) return;

  sandboxFetch
    .one(
      {
        url: `https://${hostname}`,
        method: "HEAD",
        redirect: "manual",
        anyStatus: true,
      },
      { label: "domain/autossl" }
    )
    .catch((error) => {
      console.error(
        "Failed to trigger AutoSSL for %s: %s",
        hostname,
        error && error.message ? error.message : error
      );
    });
}

module.exports = Domain;
