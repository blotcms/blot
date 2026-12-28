describe("scheduler/daily/new-posts", function () {
  const Blog = require("../../../models/blog");
  const newPosts = require("../new-posts");

  global.test.blog();

  it("leaves out sites that turned Discover off or are password protected", async function () {
    const { id } = this.blog;

    await this.blog.write({ path: "/post.txt", content: "# A new post" });
    await this.blog.rebuild();

    const titles = async () => {
      const { url } = Blog.extend(await Blog.get({ id }));
      const { blogs_with_new_posts } = await newPosts();
      const site = blogs_with_new_posts.find((blog) => blog.url === url);
      return site ? site.new_posts.map((post) => post.title) : null;
    };

    expect(await titles()).toEqual(["A new post"]);

    await Blog.set(id, { includeInDiscover: false });
    expect(await titles()).toBe(null);

    await Blog.set(id, { includeInDiscover: true, accessVersion: "locked" });
    expect(await titles()).toBe(null);

    await Blog.set(id, { accessVersion: "" });
    expect(await titles()).toEqual(["A new post"]);
  });
});
