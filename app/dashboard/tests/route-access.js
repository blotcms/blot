// Checks every route of the site app (the dashboard under /sites, the
// clients' routes under /clients, the webhooks and the public site), found
// by walking the routers' stacks, so a new route is checked without being
// added here:
//
//   - signed out, a signed-in route is refused, never served
//   - signed in, a customer can't reach another customer's site
//   - a state-changing request without a valid CSRF token is refused
//
// and that none of these requests changed anything: the Redis keys of the
// account and site it aimed at, nor the site's folder. The routes meant to be
// public or exempt from the CSRF check are listed below, so adding one is a
// visible diff.
//
// Only the sync clients whose credentials are set are mounted, and CI sets
// none but Git's, so the spec mounts the others' routers itself, where the
// app would (clients/routes.js and dashboard/site/client.js), for its run.

const site = require("../../site");
const clients = require("../../clients");
const clientSiteRoutes = require("../../clients/routes");
const clientDashboardRoutes = require("../site/client");
const folder = require("../../storage/folder");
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
  { path: /^\/questions\/ask$/, methods: ["POST"] },
  // Log in, reset a password, the second factor
  { path: /^\/sites\/log-in(\/|$)/ },
  // Sign up and pay
  { path: /^\/sites\/sign-up(\/|$)/ },
  // The link in a site transfer's email works signed out; the token is the
  // credential (account/transfer.js)
  { path: /^\/sites\/transfer(\/|$)/, methods: ["GET"] },
  // The one-time "Add to Discover" links in the maintainer's daily email;
  // the token is the credential
  { path: /^\/sites\/discover\/add(\/|$)/ },
  // Shown after an account is disabled or deleted, which signs it out
  { path: /^\/sites\/(disabled|deleted)$/ },
  // Payment webhooks, which check the provider's signature
  { path: /^\/(stripe|paypal)-webhook(\/|$)/ },
  // The sync clients' webhooks, which check the provider's signature or
  // only queue a sync, and their syncs-finished checks for specs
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

// Every sync client, with routes each must have, so a client whose routes
// went missing fails here rather than going unchecked
const CLIENT_ROUTES = {
  git: [
    "GET /sites/:handle/sync/git",
    "GET /clients/git/syncs-finished/:blogID",
  ],
  dropbox: [
    "GET /sites/:handle/sync/dropbox",
    "GET /sites/:handle/sync/dropbox/authenticate",
    "GET /clients/dropbox/authenticate",
    "POST /clients/dropbox/webhook",
  ],
  "google-drive": [
    "GET /sites/:handle/sync/google-drive",
    "POST /sites/:handle/sync/google-drive/set-up-folder",
    "POST /clients/google-drive/webhook/changes.watch/:serviceAccountId",
  ],
  onedrive: [
    "GET /sites/:handle/sync/onedrive",
    "GET /sites/:handle/sync/onedrive/authenticate",
    "GET /clients/onedrive/authenticate",
    "POST /clients/onedrive/webhook",
  ],
  icloud: [
    "GET /sites/:handle/sync/icloud",
    "POST /sites/:handle/sync/icloud/set-up-folder",
    "POST /clients/icloud/upload",
  ],
  github: [
    "GET /sites/:handle/sync/github",
    "GET /sites/:handle/sync/github/authenticate",
    "GET /clients/github/authenticate",
    "POST /clients/github/webhook",
  ],
};

let ROUTES = [];

describe("route access", function () {
  global.test.site({ login: true });
  global.test.timeout(10 * 60 * 1000);

  let unmount;

  beforeAll(function () {
    unmount = mountClients(Object.keys(CLIENT_ROUTES));
    ROUTES = dedupe(listRoutes(site));
  });

  afterAll(function () {
    unmount();
  });

  // The other customer, whose site the requests try to reach
  beforeEach(async function () {
    this.other = {};
    await util(createUser, this.other);
    await util(createBlog, this.other);
    this.marker = "Marker " + randomString(20);
    await Blog.set(this.other.blog.id, { title: this.marker });
    this.other.blog = await Blog.get({ id: this.other.blog.id });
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

    for (const name in CLIENT_ROUTES) {
      for (const route of CLIENT_ROUTES[name]) {
        const [method, path] = route.split(" ");
        expect(has(method, path)).withContext(name).toBe(true);
      }
    }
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
      watch: watchOf(this.other),
      token,
      // Sent to log in, or turned away. A POST signed out ends at the
      // dashboard's error page (400), not the log-in page (see TODO). The
      // clients' sign-in return addresses send someone with no session to
      // the Sites page, which asks them to log in.
      refused: (res) =>
        [400, 401, 403, 404].includes(res.status) ||
        (isRedirect(res) && (toLogIn(res) || toSites(res))),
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
      watch: watchOf(this.other),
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
        watch: watchOf(this.other),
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
      watch: watchOf(this),
      // 403 from the token check. Under /sites the check comes before any
      // route, so anything else got past it. The clients' routes under
      // /clients don't take the token, and a 404 there means nothing
      // answers the method.
      refused: (res, path) =>
        res.status === 403 ||
        (res.status === 404 && /^\/clients(\/|$)/.test(path)),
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
// that watch covers. Returns how many cases it checked.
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
  let before = await settle(watch);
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

    if (
      !refused(res, path, method) ||
      (this.marker && body.includes(this.marker))
    ) {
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

// Refused for a signed-in customer, as load-blog refuses a site the account
// doesn't own: a 404 page, or for a POST the redirect back to the same
// address with the error (dashboard/util/message.js). Anything else, a
// redirect to log in included, means the request wasn't refused that way.
function refusedSignedIn(res, path, method) {
  if (res.status === 404) return true;
  return (
    method === "POST" &&
    res.status === 302 &&
    res.headers.get("location") === path
  );
}

function isRedirect(res) {
  return res.status >= 300 && res.status < 400;
}

function toSites(res) {
  return /^\/sites(\?|$)/.test(res.headers.get("location") || "");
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
      (!entry.methods || entry.methods.includes(method))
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

// What a request aimed at an account and its site must leave alone
function watchOf({ user, blog }) {
  const keys = [`handle:${blog.handle}`, `email:${user.email}`];
  if (blog.domain) keys.push(`domain:${blog.domain}`);
  return { ids: [blog.id, user.uid], keys, folder: blog.id };
}

// Waits for the background work of setting up the accounts and sites to
// finish: until two readings a moment apart agree
async function settle(watch) {
  let before = await fingerprint(watch);
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    const after = await fingerprint(watch);
    if (JSON.stringify(after) === JSON.stringify(before)) return after;
    before = after;
  }
  return before;
}

// Every Redis key naming one of the ids, and the keys listed, with their
// serialized values, and every entry of the site's folder with its size and
// time
async function fingerprint({ ids, keys, folder: blogID }) {
  const values = {};
  for (const key of keys) {
    values[key] = String(await client.sendCommand(["DUMP", key]));
  }
  await listFolder(blogID, "/", values);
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

async function listFolder(blogID, dir, values) {
  let entries;
  try {
    entries = await folder.listAll(blogID, dir);
  } catch (err) {
    values["folder:" + dir] = "missing";
    return;
  }
  for (const entry of entries) {
    const path = (dir === "/" ? "" : dir) + "/" + entry.name;
    values["folder:" + path] = `${entry.isDirectory ? "d" : "f"} ${
      entry.size
    } ${entry.modified}`;
    if (entry.isDirectory) await listFolder(blogID, path, values);
  }
}

// Mounts the clients the app didn't, where it would, and returns a function
// which takes them away again
function mountClients(names) {
  const mounted = [];

  for (const name of names) {
    if (clients[name]) continue;

    const client = require("../../clients/" + name);
    client.name = name;
    clients[name] = client;

    if (client.site_routes) {
      clientSiteRoutes.use("/" + name, client.site_routes);
      mounted.push([clientSiteRoutes.stack, clientSiteRoutes.stack.at(-1)]);
    }

    if (client.dashboard_routes) {
      // Before the last layer, which sends any other client's address to
      // the Sync page
      const stack = clientDashboardRoutes.stack;
      clientDashboardRoutes.use("/" + name, client.dashboard_routes);
      const layer = stack.pop();
      stack.splice(stack.length - 1, 0, layer);
      mounted.push([stack, layer]);
    }

    mounted.push(name);
  }

  return function unmount() {
    for (const item of mounted) {
      if (typeof item === "string") {
        delete clients[item];
      } else {
        const [stack, layer] = item;
        stack.splice(stack.indexOf(layer), 1);
      }
    }
  };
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
  await page.text();
  const token = jar["__Host-csrf"];
  if (!token) throw new Error("No CSRF cookie from the log-in page");

  const res = await request(origin, jar, "/sites/log-in", {
    method: "POST",
    form: { email: user.email, password: user.fakePassword, _csrf: token },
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
