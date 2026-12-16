describe("soundcloud embeds", function () {
  const soundcloud = require("../soundcloud");
  const videoEmbed = require("../index");
  const cheerio = require("cheerio");
  const nock = require("nock");

  const PLAYER = "https://w.soundcloud.com/player/";

  const oembed = ({ src, height }) => ({
    version: 1,
    type: "rich",
    provider_name: "SoundCloud",
    height,
    width: "100%",
    html: `<iframe width="100%" height="${height}" scrolling="no" frameborder="no" src="${src}"></iframe>`,
  });

  const trackSrc =
    PLAYER +
    "?visual=true&url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F123&show_artwork=true";

  // Replies to the oEmbed request for one canonical URL
  const reply = (url, status, body) =>
    nock("https://soundcloud.com")
      .get("/oembed")
      .query((q) => q.format === "json" && q.url === url)
      .reply(status, body);

  const refused = async (href) => {
    let err, template;
    try {
      template = await soundcloud(href);
    } catch (e) {
      err = e;
    }
    expect(err.message).toEqual("Could not retrieve track properties");
    expect(template).toEqual(undefined);
  };

  beforeEach(function () {
    nock.disableNetConnect();
  });

  afterEach(function () {
    nock.cleanAll();
    nock.enableNetConnect();
  });

  it("embeds a track", async function () {
    reply(
      "https://soundcloud.com/forss/flickermood",
      200,
      oembed({ src: trackSrc, height: 166 })
    );
    expect(
      await soundcloud("https://soundcloud.com/forss/flickermood")
    ).toEqual(
      `<div style="width:0;height:0"> </div><div class="soundcloud"><iframe width="100%" height="166" scrolling="no" frameborder="no" allow="autoplay" src="${PLAYER}?visual=true&amp;url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F123&amp;show_artwork=true&amp;auto_play=false"></iframe></div>`
    );
  });

  it("embeds a set, at the height SoundCloud gives", async function () {
    reply(
      "https://soundcloud.com/forss/sets/soulhack",
      200,
      oembed({
        src: PLAYER + "?url=https%3A%2F%2Fapi.soundcloud.com%2Fplaylists%2F9",
        height: 450,
      })
    );
    const template = await soundcloud(
      "https://soundcloud.com/forss/sets/soulhack"
    );
    expect(template).toContain('height="450"');
    expect(template).toContain("auto_play=false");
  });

  it("replaces auto_play=true in the player address", async function () {
    reply(
      "https://soundcloud.com/forss/flickermood",
      200,
      oembed({ src: trackSrc + "&auto_play=true", height: 166 })
    );
    const template = await soundcloud(
      "https://soundcloud.com/forss/flickermood"
    );
    expect(template).toContain("auto_play=false");
    expect(template).not.toContain("auto_play=true");
  });

  ["www.soundcloud.com", "m.soundcloud.com"].forEach((host) => {
    it("accepts " + host, async function () {
      reply(
        "https://soundcloud.com/forss/flickermood",
        200,
        oembed({ src: trackSrc, height: 166 })
      );
      expect(await soundcloud(`https://${host}/forss/flickermood`)).toContain(
        "<iframe"
      );
    });
  });

  it("fetches the rebuilt address, not the raw href", async function () {
    reply(
      "https://soundcloud.com/forss/flickermood",
      200,
      oembed({ src: trackSrc, height: 166 })
    );
    expect(
      await soundcloud(
        "http://user:pw@soundcloud.com:8443/forss/flickermood?si=x#t=1"
      )
    ).toContain("<iframe");
  });

  [
    "",
    "not a url",
    "https://soundcloud.com",
    "https://soundcloud.com/forss",
    "https://soundcloud.com/forss/sets",
    "https://soundcloud.com/forss/likes",
    "https://soundcloud.com/forss/sets/a/b",
    "https://soundcloud.com/discover",
    "https://soundcloud.com/discover/sets",
    "https://soundcloud.com/search?q=x",
    "https://soundcloud.com/you/library",
    "https://on.soundcloud.com/abc123",
    "https://notsoundcloud.com/forss/flickermood",
    "https://soundcloud.com.evil.com/forss/flickermood",
    "https://evil-soundcloud.com/forss/flickermood",
    "https://api.soundcloud.com/forss/flickermood",
    "ftp://soundcloud.com/forss/flickermood",
  ].forEach((href) => {
    it("refuses " + JSON.stringify(href), async function () {
      // No nock set up: a fetch would fail on the disabled connection too,
      // but the message would be the same, so check nothing was requested
      await refused(href);
      expect(nock.pendingMocks()).toEqual([]);
    });
  });

  it("refuses when SoundCloud does not answer 2xx", async function () {
    reply("https://soundcloud.com/forss/flickermood", 404, "Not found");
    await refused("https://soundcloud.com/forss/flickermood");
  });

  it("does not follow a redirect", async function () {
    nock("https://soundcloud.com")
      .get("/oembed")
      .query(true)
      .reply(302, "", { Location: "http://169.254.169.254/latest/meta-data/" });
    await refused("https://soundcloud.com/forss/flickermood");
  });

  it("refuses a body that is not JSON", async function () {
    reply("https://soundcloud.com/forss/flickermood", 200, "<html></html>");
    await refused("https://soundcloud.com/forss/flickermood");
  });

  describe("a response that is not what it should be", function () {
    const href = "https://soundcloud.com/forss/flickermood";

    [
      "https://evil.com/player/?url=x",
      "http://w.soundcloud.com/player/?url=x",
      "https://w.soundcloud.com.evil.com/player/?url=x",
      "https://w.soundcloud.com@evil.com/player/?url=x",
      "https://w.soundcloud.com:8443/player/?url=x",
      "https://w.soundcloud.com/other/?url=x",
      "javascript:alert(1)",
    ].forEach((src) => {
      it("refuses a player address of " + src, async function () {
        reply(
          "https://soundcloud.com/forss/flickermood",
          200,
          oembed({ src, height: 166 })
        );
        await refused(href);
      });
    });

    it("refuses a response with no iframe", async function () {
      reply("https://soundcloud.com/forss/flickermood", 200, {
        height: 166,
        html: "<script>alert(1)</script>",
      });
      await refused(href);
    });

    [0, 5000, "166px", "166;x", null].forEach((height) => {
      it("refuses a height of " + JSON.stringify(height), async function () {
        reply("https://soundcloud.com/forss/flickermood", 200, {
          height,
          html: `<iframe src="${trackSrc}"></iframe>`,
        });
        await refused(href);
      });
    });

    it("builds the markup itself, ignoring the rest of the html", async function () {
      reply("https://soundcloud.com/forss/flickermood", 200, {
        height: 166,
        html: `<iframe src="${trackSrc}" onload="alert(1)"></iframe><script>alert(1)</script>`,
      });
      const template = await soundcloud(href);
      expect(template).not.toContain("onload");
      expect(template).not.toContain("script");
    });
  });

  describe("in a post", function () {
    const render = async (html) => {
      const $ = cheerio.load(html, { decodeEntities: false }, false);
      await videoEmbed.render($, {});
      return $;
    };

    it("embeds a bare link to a track and to a set", async function () {
      reply(
        "https://soundcloud.com/forss/flickermood",
        200,
        oembed({ src: trackSrc, height: 166 })
      );
      reply(
        "https://soundcloud.com/forss/sets/soulhack",
        200,
        oembed({ src: PLAYER + "?url=x", height: 450 })
      );
      const $ = await render(
        `<a href="https://soundcloud.com/forss/flickermood">https://soundcloud.com/forss/flickermood</a>
         <a href="https://soundcloud.com/forss/sets/soulhack">https://soundcloud.com/forss/sets/soulhack</a>`
      );
      expect($("div.soundcloud iframe").length).toEqual(2);
      expect($("a").length).toEqual(0);
    });

    it("leaves a profile and other pages as links, without fetching", async function () {
      const hrefs = [
        "https://soundcloud.com/forss",
        "https://soundcloud.com/discover",
        "https://soundcloud.com/search?q=x",
        "https://soundcloud.com/you/library",
        "https://notsoundcloud.com/forss/flickermood",
      ];
      const $ = await render(
        hrefs.map((h) => `<a href="${h}">${h}</a>`).join("\n")
      );
      expect($("iframe").length).toEqual(0);
      expect($("a").length).toEqual(hrefs.length);
    });

    it("leaves a link with its own text", async function () {
      const $ = await render(
        '<a href="https://soundcloud.com/forss/flickermood">my favourite</a>'
      );
      expect($("iframe").length).toEqual(0);
      expect($("a").text()).toEqual("my favourite");
    });

    it("leaves the link, and flags it, when the fetch fails", async function () {
      const { collect } = require("../../../flags");
      reply("https://soundcloud.com/forss/flickermood", 500, "error");
      const href = "https://soundcloud.com/forss/flickermood";
      const $ = cheerio.load(`<a href="${href}">${href}</a>`);
      const { flags } = await collect(() => videoEmbed.render($, {}));
      expect($("iframe").length).toEqual(0);
      expect($("a").length).toEqual(1);
      expect(flags).toEqual([{ code: "EMBED_FAILED", targets: [href] }]);
    });
  });
});
