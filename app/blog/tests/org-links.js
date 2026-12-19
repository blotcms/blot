describe("org links", function () {
  require("./util/setup")();

  global.test.timeout(10 * 1000);

  beforeEach(async function () {
    await this.template({ "entry.html": "{{{entry.html}}}" });
  });

  it("links to the post another .org file became", async function () {
    await this.write({
      path: "/Notes/Another test.org",
      content: [
        "Title: Another test",
        "Link: another",
        "",
        "* Some Heading",
        "",
        "Text.",
        "",
        "* Elsewhere",
        ":PROPERTIES:",
        ":CUSTOM_ID: custom-id",
        ":END:",
      ].join("\n"),
    });
    await this.write({
      path: "/Notes/Test.org",
      content: [
        "Title: Test",
        "Link: test",
        "",
        "[[file:Another test.org][Described]]",
        "",
        "[[file:Another test.org]]",
        "",
        "[[file:/Notes/Another test.org][Absolute]]",
        "",
        "[[file:Another test.org::*Some Heading][Heading]]",
        "",
        "[[file:Another test.org::#custom-id][Custom anchor]]",
        "",
        "[[file:Another test.org::Text][Search]]",
      ].join("\n"),
    });
    await this.blog.rebuild();

    const another = await this.text("/another");
    expect(another).toContain('id="some-heading"');
    expect(another).toContain('id="custom-id"');

    const body = await this.text("/test");
    expect(body).toContain('<a href="/another">Described</a>');
    // With no description, the link shows the post's title
    expect(body).toContain('<a href="/another">Another test</a>');
    expect(body).toContain('<a href="/another">Absolute</a>');
    expect(body).toContain('<a href="/another#some-heading">Heading</a>');
    expect(body).toContain('<a href="/another#custom-id">Custom anchor</a>');
    expect(body).toContain('<a href="/another">Search</a>');
    expect(body).not.toContain("wikilink");
  });

  it("links to a heading in the same post", async function () {
    await this.write({
      path: "/Post.org",
      content: [
        "Title: Post",
        "Link: post",
        "",
        "* First part",
        "",
        "[[*Second part][Onwards]]",
        "",
        "* Second part",
      ].join("\n"),
    });
    await this.blog.rebuild();

    const body = await this.text("/post");
    expect(body).toContain('<a href="#second-part">Onwards</a>');
  });

  it("leaves a link to a missing .org file pointing at its path", async function () {
    await this.write({
      path: "/Post.org",
      content: [
        "Title: Post",
        "Link: post",
        "",
        "[[file:missing.org][Gone]]",
      ].join("\n"),
    });
    await this.blog.rebuild();

    const body = await this.text("/post");
    expect(body).toContain('<a href="missing.org">Gone</a>');
  });
});
