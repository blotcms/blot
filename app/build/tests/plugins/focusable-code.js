const build = require("../..");
const folder = require("../../../storage/folder");

describe("code blocks", function () {
  require("./util/setup")();

  it("can take focus, so a scrolling one works with the keyboard", async function () {
    const path = "/focusable-code.txt";

    await folder.write(this.blog.id, path, "Hi\n\n```\nlong line\n```\n");

    const entry = await build(this.blog, path);

    expect(entry.html).toMatch(/<pre[^>]* tabindex="0"/);
  });

  it("keeps a tabindex the author set", async function () {
    const path = "/focusable-code.html";

    await folder.write(
      this.blog.id,
      path,
      '<p>Hi</p><pre tabindex="-1">code</pre><pre>more</pre>'
    );

    const entry = await build(this.blog, path);

    expect(entry.html).toContain('<pre tabindex="-1">code</pre>');
    expect(entry.html).toContain('<pre tabindex="0">more</pre>');
  });
});
