// Sign up from start to finish (#3341). The first spec pays the way a
// customer does, in Chrome: the real payment form, Stripe.js and its card
// fields, Stripe's test card, then the password and first-site steps. It
// needs Chrome and Stripe test-mode keys (BLOT_STRIPE_KEY, BLOT_STRIPE_SECRET
// starting pk_test_ and sk_test_), and is pending without them. The second
// signs up through a link with an access token, which accounts paid for
// elsewhere (PayPal, institutions) use, and needs neither.
describe("Blot sign up", function () {
  const config = require("config");
  const User = require("models/user");
  const Blog = require("models/blog");
  const stripe = require("helper/stripe");
  const browser = require("./util/browser");

  global.test.site();

  const email = "sign-up-spec@example.com";
  const TIMEOUT = 3 * 60 * 1000;

  // Removes the account the spec made, its sites, and its Stripe customer,
  // which cancels the test subscription
  afterEach(async function () {
    const user = await User.getByEmail(email);

    if (!user) return;

    for (const blogID of user.blogs || []) await Blog.remove(blogID);

    const customer = user.subscription && user.subscription.customer;
    if (customer) await stripe.client().customers.del(customer);

    await User.remove(user.uid);
  }, TIMEOUT);

  let puppeteer = null;
  try {
    puppeteer = require("puppeteer");
  } catch (e) {
    // pending below
  }

  const testKeys =
    /^pk_test_/.test(config.stripe.key || "") &&
    /^sk_test_/.test(config.stripe.secret || "");

  it(
    "takes a card payment and makes the account and its first site",
    async function () {
      if (!puppeteer) return pending("Chrome (puppeteer) is not installed");
      if (!testKeys) return pending("Stripe test-mode keys are not set");

      const chrome = await puppeteer.launch({
        headless: true,
        args: [
          "--no-sandbox",
          "--disable-setuid-sandbox",
          "--disable-dev-shm-usage",
        ],
      });

      try {
        const page = await chrome.newPage();
        const errors = [];
        page.on("pageerror", (err) => errors.push(err.message));

        // Pages come straight from the test server. Their CSS, JS and
        // images are on the CDN's host, which only the test server's
        // fetch can reach: it answers for every host (global.test.site)
        const cdn = new URL(config.cdn.origin).host;
        await page.setRequestInterception(true);
        page.on("request", async (request) => {
          const url = new URL(request.url());
          if (url.host !== cdn) return request.continue();

          try {
            const res = await this.fetch(request.url());
            const headers = {};
            res.headers.forEach((value, name) => {
              if (!["content-encoding", "content-length"].includes(name))
                headers[name] = value;
            });
            await request.respond({
              status: res.status,
              headers,
              body: Buffer.from(await res.arrayBuffer()),
            });
          } catch (err) {
            await request.abort();
          }
        });

        await page.goto(this.origin + "/sites/sign-up", {
          waitUntil: "load",
        });

        // Stripe.js puts each card field in a frame of its own
        await page.waitForSelector("#card-number iframe", { timeout: 60000 });
        await page.type("#email", email);
        await typeInStripeField(page, "cardnumber", "4242424242424242");
        await typeInStripeField(page, "exp-date", "12 / 40");
        await typeInStripeField(page, "cvc", "123");

        await Promise.all([
          page.waitForNavigation({ timeout: 90000 }),
          page.click('#card_action [type="submit"]'),
        ]);

        expect(new URL(page.url()).pathname).toEqual(
          "/sites/sign-up/create-account"
        );

        await page.type("input[name=password]", "password");
        await Promise.all([
          page.waitForNavigation(),
          page.click('form [type="submit"]'),
        ]);

        expect(new URL(page.url()).pathname).toEqual(
          "/sites/account/create-site"
        );

        await page.type("input[name=title]", "Test Site");
        await Promise.all([
          page.waitForNavigation(),
          page.click('form [type="submit"]'),
        ]);

        expect(new URL(page.url()).pathname).toMatch(
          /^\/sites\/[a-z0-9-]+\/sync$/
        );
        expect(errors).toEqual([]);

        // Stripe has the customer, with an active monthly subscription
        const user = await User.getByEmail(email);
        expect(user.subscription.customer).toMatch(/^cus_/);
        expect(user.subscription.status).toEqual("active");
      } finally {
        await chrome.close();
      }
    },
    TIMEOUT
  );

  it("works through a sign-up link, without paying", async function () {
    const page = browser(this);

    const token = await User.generateAccessToken({ uid: "sign-up" });

    await page.goto("/sites/sign-up/paid/" + token);
    page.type("input[name=email]", email);
    await page.click("[type=submit]");

    expect(page.url).toEqual(this.origin + "/sites/sign-up/create-account");

    page.type("input[name=password]", "password");
    await page.click("[type=submit]");

    expect(page.url).toEqual(this.origin + "/sites/account/create-site");

    page.type("input[name=title]", "Test Site");
    await page.click("[type=submit]");

    expect(page.pathname).toMatch(/^\/sites\/[a-z0-9-]+\/sync$/);
  });

  // Types into the input named `name` inside whichever of Stripe's frames
  // has it, once that frame has drawn it
  async function typeInStripeField(page, name, text) {
    const deadline = Date.now() + 60000;

    while (Date.now() < deadline) {
      for (const frame of page.frames()) {
        const input = await frame.$(`input[name="${name}"]`).catch(() => null);
        if (input) {
          await input.type(text, { delay: 20 });
          return;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    throw new Error("Stripe's " + name + " field never appeared");
  }
});
