// Checks every route of the site app (the dashboard under /sites, the
// clients' routes under /clients, the webhooks and the public site), found
// by walking the routers' stacks, so a new route is checked without being
// added here:
//
//   - signed out, a signed-in route is refused, never served
//   - signed in, a customer can't reach another customer's site
//   - a state-changing request without a valid CSRF token is refused
//
// and that none of these requests changed anything in Redis. The routes
// meant to be public or exempt from the CSRF check are listed below, so
// adding one is a visible diff.

const site = require("../../site");
const Blog = require("../../models/blog");
const client = require("../../models/client");
const listRoutes = require("../../../scripts/tests/util/listRoutes");
const createUser = require("../../../scripts/tests/util/createUser");
const removeUser = require("../../../scripts/tests/util/removeUser");
const createBlog = require("../../../scripts/tests/util/createBlog");
const removeBlog = require("../../../scripts/tests/util/removeBlog");
const randomString = require("../../../scripts/tests/util/randomString");

// Routes anyone may use signed out. Each is matched against the route's
// path as the router declares it (":handle", not a real handle).
const PUBLIC = [
  // The public site: documentation, questions, the template gallery,
  // updates, the footer's currency and service status
  { path: /^\/(?!sites(\/|$)|clients(\/|$))/, methods: ["GET"] },
  // Anyone may ask a question; one asked signed out is emailed to the
  // maintainer to post (documentation/questions)
  { path: /^\/questions\/ask$/, methods: ["POST", "ALL", "USE"] },
  // Log in, reset a password, the second factor
  { path: /^\/sites\/log-in(\/|$)/ },
  // Sign up and pay
  { path: /^\/sites\/sign-up(\/|$)/ },
  // The link in a site transfer's email works signed out; the token is the
  // credential (account/transfer.js)
  { path: /^\/sites\/transfer(\/|$)/ },
  // The one-time "Add to Discover" links in the maintainer's daily email;
  // the token is the credential
  { path: /^\/sites\/discover\/add(\/|$)/ },
  // Shown after an account is disabled or deleted, which signs it out
  { path: /^\/sites\/(disabled|deleted)$/ },
  // Payment webhooks, which check the provider's signature
  { path: /^\/(stripe|paypal)-webhook(\/|$)/ },
  // The sync clients' webhooks, which check the provider's signature or
  // only queue a sync. Only the clients configured in this environment are
  // mounted, so some of these may match nothing here.
  { path: /^\/clients\/(dropbox|github|onedrive|google-drive)\/webhook/ },
  // The iCloud macserver's routes, which check its shared secret
  { path: /^\/clients\/icloud(\/|$)/ },
  // The newsletter: signing up, and the cancel link in its emails, whose
  // guid is the credential (one-click unsubscribe posts to it, RFC 8058)
  { path: /^\/updates\/(sign-up|cancel)(\/|$)/ },
  // Whether a blog's syncs have finished, for specs; says only true or false
  { path: /^\/clients\/git\/syncs-finished\// },
  // Git's smart HTTP, which asks for the blog's git password (basic auth)
  { path: /^\/clients\/git\/\*rest$/ },
];

// State-changing routes that don't use the dashboard's CSRF token, because
// the request doesn't come from a page of ours with the visitor's cookies.
const CSRF_EXEMPT = [
  // Payment webhooks, which check the provider's signature
  { path: /^\/(stripe|paypal)-webhook(\/|$)/ },
  // The sync clients' webhooks and the iCloud macserver
  { path: /^\/clients\/(dropbox|github|onedrive|google-drive)\/webhook/ },
  { path: /^\/clients\/icloud(\/|$)/ },
  // Git pushes, with the blog's git password (basic auth)
  { path: /^\/clients\/git\/\*rest$/ },
  // The newsletter's sign-up form and cancel link, which act on an email
  // address, not on a signed-in account
  { path: /^\/updates\/(sign-up|cancel)(\/|$)/ },
];

// Cases left pending until a fix lands, as { check, method, path } with check
// one of "signed out", "another site" or "csrf". Each needs a comment; the
// details are reported separately.
const PENDING = [];

const STATE_CHANGING = ["POST", "PUT", "PATCH", "DELETE"];

const ROUTES = dedupe(listRoutes(site));

describe("route access", function () {
  global.test.site({ login: true });
  global.test.timeout(10 * 60 * 1000);

  // The other customer, whose site the requests try to reach
  beforeEach(async function () {
    this.other = {};
    await util(createUser, this.other);
    await util(createBlog, this.other);
    this.marker = "Marker " + randomString(20);
    await Blog.set(this.other.blog.id, { title: this.marker });
  });

  afterEach(async function () {
    await util(removeBlog, this.other);
    await util(removeUser, this.other);
  });

  it("finds the routes", function () {
    const has = (method, path) =>
      ROUTES.some((r) => r.method === method && r.path === path);

    expect(ROUTES.length).toBeGreaterThan(300);
    expect(has("GET", "/sites/:handle/title")).toBe(true);
    expect(has("POST", "/sites/:handle/delete/confirm")).toBe(true);
    expect(has("POST", "/sites/account/log-out")).toBe(true);
    expect(has("POST", "/stripe-webhook")).toBe(true);
    expect(
      has("GET", "/sites/:handle/template/:templateSlug/source-code")
    ).toBe(true);
  });

  it("refuses signed-in routes to a visitor who is signed out", async function () {
    const jar = {};
    // A CSRF cookie and token, so a POST is refused for being signed out
    // and not only for its token
    await request(this.origin, jar, "/sites/log-in");
    const token = jar["__Host-csrf"];
    expect(token).toBeTruthy();

    const cases = [];
    for (const route of ROUTES) {
      if (
        route.path.startsWith("/sites") ||
        route.path.startsWith("/clients")
      ) {
        for (const method of methodsOf(route)) cases.push({ route, method });
      } else {
        // On the public site, only what changes something
        for (const method of methodsOf(route))
          if (STATE_CHANGING.includes(method)) cases.push({ route, method });
      }
    }

    const checked = await check.call(this, {
      name: "signed out",
      cases: cases.filter(
        ({ route, method }) => !allowed(PUBLIC, route, method)
      ),
      jar,
      handle: this.other.blog.handle,
      watch: [this.other.blog.id, this.other.user.uid],
      token,
      // A POST signed out ends at the dashboard's error page (400), not the
      // log-in page, which still refuses it
      refused: (res) =>
        [400, 401, 403, 404].includes(res.status) ||
        (isRedirect(res) && toLogIn(res)),
    });

    expect(checked).toBeGreaterThan(200);
  });

  it("refuses another customer's site to a signed-in customer", async function () {
    const handleRoutes = ROUTES.filter((r) => r.path.includes(":handle"));
    const cases = [];
    for (const route of handleRoutes)
      for (const method of methodsOf(route)) cases.push({ route, method });

    // A customer with a site of their own
    const withSite = await check.call(this, {
      name: "another site",
      cases,
      jar: this.cookies,
      handle: this.other.blog.handle,
      watch: [this.other.blog.id, this.other.user.uid],
      token: this.cookies["__Host-csrf"],
      refused: refusedSignedIn,
    });

    // A customer with no sites
    const empty = {};
    await util(createUser, empty);
    try {
      const jar = {};
      await signIn(this.origin, jar, empty.user);
      await check.call(this, {
        name: "another site",
        label: "with no sites",
        cases,
        jar,
        handle: this.other.blog.handle,
        watch: [this.other.blog.id, this.other.user.uid],
        token: jar["__Host-csrf"],
        refused: refusedSignedIn,
      });
    } finally {
      await util(removeUser, empty);
    }

    expect(withSite).toBeGreaterThan(200);

    // Still signed in, so the refusals above weren't for being signed out
    const own = await request(
      this.origin,
      this.cookies,
      `/sites/${this.blog.handle}/title`
    );
    expect(own.status).toBe(200);
  });

  it("refuses a state-changing request without a valid CSRF token", async function () {
    const cases = [];
    for (const route of ROUTES)
      for (const method of methodsOf(route))
        if (STATE_CHANGING.includes(method)) cases.push({ route, method });

    const options = {
      name: "csrf",
      cases: cases.filter(
        ({ route, method }) => !allowed(CSRF_EXEMPT, route, method)
      ),
      jar: this.cookies,
      // The customer's own site, so a request would act if it got through
      handle: this.blog.handle,
      watch: [this.blog.id, this.user.uid],
      // 403 from the token check, or 404 where nothing answers the method
      // (the read-only gate in front of /clients)
      refused: (res) => res.status === 403 || res.status === 404,
    };

    // No token, then a token which doesn't match the cookie
    const checked = await check.call(this, { ...options, label: "no token" });
    await check.call(this, {
      ...options,
      label: "wrong token",
      token: randomString(64),
    });

    expect(checked).toBeGreaterThan(50);
  });

  for (const { check: name, method, path } of PENDING) {
    xit(`${name}: ${method} ${path}`, function () {});
  }
});

// Requests each case in turn and expects it refused, with nothing changed
// in Redis for the ids in watch. Returns how many cases it checked.
async function check({
  name,
  label,
  cases,
  jar,
  handle,
  watch,
  token,
  refused,
}) {
  const failures = [];
  const skipped = PENDING.filter((p) => p.check === name);
  let before = await fingerprint(watch);
  let count = 0;

  for (const { route, method } of cases) {
    if (skipped.some((p) => p.method === method && p.path === route.path))
      continue;

    const path = concrete(route.path, handle);
    const form = STATE_CHANGING.includes(method)
      ? token
        ? { _csrf: token }
        : {}
      : null;

    let res;
    let body;
    try {
      res = await request(this.origin, jar, path, { method, form });
      body = await res.text();
    } catch (err) {
      failures.push(`${method} ${route.path}: ${err.message}`);
      continue;
    }

    count++;

    const after = await fingerprint(watch);
    const changed = Object.keys({ ...before, ...after }).filter(
      (key) => before[key] !== after[key]
    );
    before = after;

    if (!refused(res) || (this.marker && body.includes(this.marker))) {
      failures.push(
        `${method} ${route.path}: ${res.status} ${res.headers.get("location") || ""}`
      );
    }

    if (changed.length) {
      failures.push(`${method} ${route.path}: changed ${changed.join(", ")}`);
    }
  }

  console.log(
    `Route access (${name}${label ? ", " + label : ""}): checked ${count} requests`
  );

  expect(failures).toEqual([]);

  return count;
}

// Refused for a signed-in customer: not found or forbidden, or sent back
// to a page of the dashboard with an error. A redirect to the log-in page
// means the customer was signed out, so the check proves nothing.
function refusedSignedIn(res) {
  if ([400, 401, 403, 404].includes(res.status)) return true;
  if (res.status >= 500) return true;
  return isRedirect(res) && !toLogIn(res);
}

function isRedirect(res) {
  return res.status >= 300 && res.status < 400;
}

function toLogIn(res) {
  return /^(\/sites)?\/log-in(\?|\/|$)/.test(res.headers.get("location") || "");
}

// The routes' methods to request: a route for every method is requested
// with GET and POST, and so is middleware under /sites and /clients. On the
// public site middleware serves files and redirects, so only GET.
function methodsOf(route) {
  if (route.method === "ALL") return ["GET", "POST"];
  if (route.method === "USE")
    return /^\/(sites|clients)(\/|$)/.test(route.path)
      ? ["GET", "POST"]
      : ["GET"];
  if (route.method === "HEAD" || route.method === "OPTIONS") return [];
  return [route.method];
}

function allowed(list, route, method) {
  return list.some(
    (entry) =>
      entry.path.test(route.path) &&
      (!entry.methods ||
        entry.methods.includes(method) ||
        entry.methods.includes(route.method))
  );
}

// A URL for the route's path, with the handle given and "x" for every
// other parameter. Optional groups are left out.
function concrete(path, handle) {
  return path
    .replace(/\{[^{}]*\*[^{}]*\}/g, "")
    .replace(/\*\w+/g, "x")
    .replace(/:handle\b/g, handle)
    .replace(/:\w+/g, "x")
    .replace(/[{}]/g, "");
}

function dedupe(routes) {
  const seen = new Set();
  return routes.filter((route) => {
    const key = route.method + " " + route.path;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Every Redis key naming one of the ids, with its serialized value
async function fingerprint(ids) {
  const values = {};
  for (const id of ids) {
    for await (const keys of client.scanIterator({
      MATCH: `*${id}*`,
      COUNT: 1000,
    })) {
      for (const key of [].concat(keys)) {
        values[key] = String(await client.sendCommand(["DUMP", key]));
      }
    }
  }
  return values;
}

async function request(origin, jar, path, { method = "GET", form } = {}) {
  const headers = {};
  const cookie = Object.entries(jar)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
  if (cookie) headers.Cookie = cookie;

  let body;
  if (form) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(form).toString();
  }

  const res = await fetch(new URL(path, origin), {
    method,
    headers,
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(20 * 1000),
  });

  for (const raw of res.headers.getSetCookie()) {
    const pair = raw.split(";")[0];
    const eq = pair.indexOf("=");
    if (eq > 0) jar[pair.slice(0, eq).trim()] = pair.slice(eq + 1);
  }

  return res;
}

async function signIn(origin, jar, user) {
  const page = await request(origin, jar, "/sites/log-in");
  const match = (await page.text()).match(/name="_csrf" value="([^"]+)"/);
  if (!match) throw new Error("No CSRF token on the log-in page");

  const res = await request(origin, jar, "/sites/log-in", {
    method: "POST",
    form: { email: user.email, password: user.fakePassword, _csrf: match[1] },
  });
  await res.text();
  if (res.status !== 302 || !jar["connect.sid"])
    throw new Error("Could not sign in: " + res.status);
}

// The spec utils take a callback and read and write their context
function util(fn, context) {
  return new Promise((resolve, reject) =>
    fn.call(context, (err) => (err ? reject(err) : resolve()))
  );
}
