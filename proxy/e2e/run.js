// End-to-end checks that drive requests THROUGH the proxy container to the
// Blot app container. No dependencies - plain node. Run by
// .github/workflows/app-e2e.yml after `docker compose up`.
//
//   PROXY_ORIGIN   base URL of the proxy (default https://127.0.0.1)
//   BLOT_HOST      Host header the proxy routes the site on (default localhost)
//   E2E_EMAIL      seeded user's email
//   E2E_PASSWORD   seeded user's password
//
// The proxy terminates TLS with the image's self-signed placeholder cert, so
// certificate verification is disabled here. The Blot dashboard lives under
// /sites (see app/site/index.js).

const https = require("https");
const http = require("http");
const { URL } = require("url");

const PROXY_ORIGIN = process.env.PROXY_ORIGIN || "https://127.0.0.1";
const HOST = process.env.BLOT_HOST || "localhost";
const EMAIL = process.env.E2E_EMAIL || "e2e@example.com";
const PASSWORD = process.env.E2E_PASSWORD || "e2e-password";
// A real blog seeded by proxy/e2e/seed-blog.js, served on its own vhost.
const BLOG_HOST = process.env.E2E_BLOG_HOST || "e2eblog." + HOST;
const BLOG_TITLE = process.env.E2E_BLOG_TITLE || "Hello from the e2e blog";

let failures = 0;
let passes = 0;

function check(name, cond, detail) {
  if (cond) {
    passes++;
    console.log("  ok  -", name);
  } else {
    failures++;
    console.log("  FAIL -", name, detail ? "->  " + detail : "");
  }
}

function mergeCookies(jar, setCookie) {
  for (const raw of setCookie || []) {
    const [pair] = raw.split(";");
    const idx = pair.indexOf("=");
    if (idx === -1) continue;
    jar[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
  }
}
function cookieHeader(jar) {
  return Object.entries(jar)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function once(path, { method = "GET", jar, body, headers = {} } = {}) {
  const url = new URL(path, PROXY_ORIGIN);
  const mod = url.protocol === "https:" ? https : http;
  const opts = {
    method,
    hostname: url.hostname,
    port: url.port || (url.protocol === "https:" ? 443 : 80),
    path: url.pathname + url.search,
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; blot-proxy-e2e)",
      Host: HOST,
      ...headers,
    },
    rejectUnauthorized: false,
  };
  if (jar && Object.keys(jar).length) opts.headers.Cookie = cookieHeader(jar);
  let payload;
  if (body) {
    payload = new URLSearchParams(body).toString();
    opts.headers["Content-Type"] = "application/x-www-form-urlencoded";
    opts.headers["Content-Length"] = Buffer.byteLength(payload);
  }
  return new Promise((resolve, reject) => {
    const req = mod.request(opts, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        if (jar) mergeCookies(jar, res.headers["set-cookie"]);
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.on("error", reject);
    req.setTimeout(15000, () => req.destroy(new Error("request timed out")));
    if (payload) req.write(payload);
    req.end();
  });
}

// Follow up to `max` redirects, rewriting absolute Location URLs back onto the
// proxy origin (+ Host header) and carrying the cookie jar. 301/302 downgrade
// to GET, like a browser.
async function request(path, opts = {}, max = 5) {
  let res = await once(path, opts);
  let hops = 0;
  let nextOpts;
  while (
    res.status >= 300 &&
    res.status < 400 &&
    res.headers.location &&
    hops < max
  ) {
    hops++;
    const loc = new URL(res.headers.location, PROXY_ORIGIN);
    const nextPath = loc.pathname + loc.search;
    nextOpts =
      res.status === 307 || res.status === 308
        ? { ...opts, jar: opts.jar }
        : { jar: opts.jar, headers: opts.headers };
    res = await once(nextPath, nextOpts);
  }
  res.hops = hops;
  return res;
}

// The stack is up (compose waited for health checks) before the first check
// runs, but "up" is not "answering through the proxy": wait a bounded time for
// the site host to get a non-5xx answer via the proxy, then fail loudly, so a
// stack that never became ready is one clear error rather than a wall of 502s.
async function waitForUpstream(timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  let last = "no response";
  while (Date.now() < deadline) {
    try {
      const res = await once("/");
      if (res.status < 500) return true;
      last = "status " + res.status;
    } catch (err) {
      last = err.message;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  console.log(
    "  FAIL - upstream never became ready through the proxy ->",
    last
  );
  return false;
}

(async function main() {
  if (!(await waitForUpstream())) process.exit(1);

  // 1. The proxy answers its own health check.
  const health = await request("/health");
  check(
    "proxy /health returns 200",
    health.status === 200,
    "got " + health.status
  );

  // 2. The marketing site is reachable through the proxy.
  const home = await request("/");
  check(
    "GET / routes to the app (2xx)",
    home.status >= 200 && home.status < 300,
    "got " + home.status
  );
  check("GET / returns a non-empty body", home.body.length > 0);

  // 3. The sign-in page renders (dashboard lives under /sites). Do this with
  //    the cookie jar so we pick up the __Host-csrf cookie + token.
  const jar = {};
  const loginPage = await request("/sites/log-in", { jar });
  check(
    "GET /sites/log-in returns 200",
    loginPage.status === 200,
    "got " + loginPage.status
  );
  check(
    "sign-in page has email + password fields",
    /name=["']?email/.test(loginPage.body) &&
      /name=["']?password/.test(loginPage.body)
  );
  const csrf = (loginPage.body.match(
    /name=["']?_csrf["']?\s+value=["']([^"']+)["']/
  ) || [])[1];
  check(
    "sign-in page carries a CSRF token",
    !!csrf,
    csrf ? "" : "no _csrf field found"
  );

  // 4. The dashboard requires auth.
  const anonSites = await once("/sites");
  check(
    "GET /sites while logged out redirects to log-in",
    anonSites.status >= 300 &&
      anonSites.status < 400 &&
      /log-in/.test(anonSites.headers.location || ""),
    `status ${anonSites.status} location ${anonSites.headers.location}`
  );

  // 5. Sign in with the seeded user (double-submit CSRF: cookie in the jar,
  //    token in the body).
  const signIn = await request("/sites/log-in", {
    method: "POST",
    jar,
    body: { email: EMAIL, password: PASSWORD, _csrf: csrf },
  });
  check(
    "POST sign-in sets a session cookie",
    Object.keys(jar).length > 0,
    JSON.stringify(jar)
  );
  check(
    "after sign-in the dashboard is reachable (200)",
    signIn.status === 200,
    "got " + signIn.status + " after " + signIn.hops + " hop(s)"
  );

  // 6. Session works on a fresh request.
  const authedSites = await request("/sites", { jar });
  check(
    "GET /sites while logged in returns 200",
    authedSites.status === 200,
    "got " + authedSites.status + " location " + authedSites.headers.location
  );

  // 6b. The main dashboard pages render for the seeded blog: the site list, the
  //     blog's own page and its settings, the client and template pages, and
  //     the account pages. 200 plus, where known, text only that page has, so
  //     an error page or a wrong redirect target fails.
  const handle = BLOG_HOST.split(".")[0];
  const pages = [
    ["/sites", handle],
    [`/sites/${handle}`, handle],
    [`/sites/${handle}/settings`, "Writing and formatting"],
    [`/sites/${handle}/title`, 'name="title"'],
    [`/sites/${handle}/client`, ""],
    [`/sites/${handle}/template`, ""],
    ["/sites/account/email", EMAIL],
    ["/sites/account/password", ""],
  ];
  for (const [page, text] of pages) {
    const res = await request(page, { jar });
    check(
      `dashboard ${page} renders`,
      res.status === 200 && res.body.includes(text),
      `got ${res.status}, ${res.body.includes(text) ? "" : "no "}"${text}" in body`
    );
  }

  // 6c. A real seeded blog renders through the proxy on its own vhost, and the
  //     proxy cache engages for blog traffic (MISS then HIT). Before the title
  //     is saved (6d): saving it purges the blog's host in the background
  //     (models/blog/flushCache.js), and a purge that lands during the first
  //     request or between the two voids the cached page, so the second would
  //     be a MISS. Purges are per host, so no other page of the blog escapes it.
  const blogOpts = { headers: { Host: BLOG_HOST } };
  const blog1 = await request("/", blogOpts);
  check(
    "GET / on the blog host returns 200",
    blog1.status === 200,
    "got " + blog1.status + " location " + blog1.headers.location
  );
  check(
    "blog page contains the seeded post title",
    blog1.body.includes(BLOG_TITLE),
    "title not found in body"
  );
  check(
    "first blog hit is a cache MISS",
    (blog1.headers["blot-cache"] || "").toUpperCase() === "MISS",
    "Blot-Cache: " + blog1.headers["blot-cache"]
  );
  const blog2 = await request("/", blogOpts);
  check(
    "second blog hit is a cache HIT",
    (blog2.headers["blot-cache"] || "").toUpperCase() === "HIT",
    "Blot-Cache: " + blog2.headers["blot-cache"]
  );

  // 6d. Saving a setting works and publishes: change the blog's title through
  //     the dashboard form and read it back (the blog itself is checked below).
  const newTitle = "E2E title " + Date.now();
  const saved = await request(`/sites/${handle}/title`, {
    method: "POST",
    jar,
    body: { title: newTitle, _csrf: csrf },
  });
  check(
    "POST the blog title saves",
    saved.status === 200,
    "got " + saved.status
  );
  const form = await request(`/sites/${handle}/title`, { jar });
  check("the dashboard shows the saved title", form.body.includes(newTitle));

  // 7. Sign out, then the session no longer works (log-out is also a
  //    CSRF-protected mutation).
  const signOut = await once("/sites/account/log-out", {
    method: "POST",
    jar,
    body: { _csrf: csrf },
  });
  check(
    "POST log-out succeeds",
    signOut.status >= 200 && signOut.status < 400,
    "got " + signOut.status
  );
  const afterLogout = await once("/sites", { jar });
  check(
    "GET /sites after log-out redirects to log-in",
    afterLogout.status >= 300 &&
      afterLogout.status < 400 &&
      /log-in/.test(afterLogout.headers.location || ""),
    `status ${afterLogout.status} location ${afterLogout.headers.location}`
  );

  // 8. The proxy's hardening rules apply end to end (blog traffic path).
  // nginx `return 444` closes the connection with no HTTP response, so Node
  // sees ECONNRESET rather than a status code (see proxy/e2e/checks.sh).
  let gitBlocked;
  let gitDetail;
  try {
    const git = await once("/.git/config", { headers: { Host: BLOG_HOST } });
    gitBlocked = git.status === 444 || git.status === 403 || git.status === 404;
    gitDetail = "got " + git.status;
  } catch (err) {
    gitBlocked =
      err &&
      (err.code === "ECONNRESET" ||
        err.code === "ECONNREFUSED" ||
        /socket hang up/i.test(err.message || ""));
    gitDetail = err && (err.code || err.message);
  }
  check("GET /.git/config on a blog host is blocked", gitBlocked, gitDetail);

  // The saved title (6d) is on the published blog. Its pages carry the title in
  // their meta tags; the proxy cache entry for the old page is purged in the
  // background, so poll briefly. After the MISS/HIT checks, which need the
  // blog's first request to be theirs.
  let published = false;
  for (let i = 0; i < 20 && !published; i++) {
    published = (await request("/", blogOpts)).body.includes(newTitle);
    if (!published) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  check("the saved title is on the published blog", published);

  const missing = await once("/nope-" + Date.now(), blogOpts);
  check(
    "unknown blog path returns 404 from the app",
    missing.status === 404,
    "got " + missing.status
  );

  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
})().catch((err) => {
  console.error("e2e runner crashed:", err);
  process.exit(1);
});
