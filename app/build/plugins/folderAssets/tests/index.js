describe("folderAssets plugin", function () {
  const build = require("../../../index");
  const fs = require("fs-extra");
  const folder = require("../../../../storage/folder");
  const os = require("os");
  const BLOT_CDN_TOKEN = require("../../../../blog/render/replaceFolderLinks/cdnToken");

  global.test.blog();

  const buildEntry = (blog, path) => build(blog, path);

  const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  const tokenRegex = (path) =>
    new RegExp(
      `${escapeRegex(BLOT_CDN_TOKEN)}/[^/"]+/folder/v-[a-f0-9]{8}[^"]*${path}`
    );

  it("bakes a relative folder link into a %%BLOT_CDN%%-prefixed, versioned URL at build time", async function () {
    const path = "/Hello.txt";
    const contents = "![Image](photo.jpg)";

    await folder.write(this.blog.id, path, contents);
    await folder.write(this.blog.id, "/photo.jpg", "fake image data");

    const entry = await buildEntry(this.blog, path);

    expect(entry.html).toMatch(tokenRegex("/photo\\.jpg"));
  });

  describe("in an image's EXIF ImageDescription", function () {
    // Its description is "[Original](original.zip), ![Detail](detail.jpg),
    // [Missing](missing.pdf) and [Elsewhere](https://example.com)"
    const image = require("path").join(
      __dirname,
      "../../../converters/img/tests/descriptions/relative.jpg"
    );

    beforeEach(async function () {
      await folder.writeFrom(this.blog.id, "/photos/Sunset.jpg", image);
      await folder.write(this.blog.id, "/photos/original.zip", "zip data");
      await folder.write(this.blog.id, "/photos/detail.jpg", "fake image data");
    });

    it("resolves relative links against the image's folder and bakes them", async function () {
      const entry = await buildEntry(this.blog, "/photos/Sunset.jpg");
      const description = entry.exif.ImageDescription;

      expect(description).toMatch(tokenRegex("/photos/original\\.zip"));
      expect(description).toMatch(tokenRegex("/photos/detail\\.jpg"));
      expect(description).toContain('alt="Detail"');
      expect(description).toContain('href="/photos/missing.pdf"');
      expect(description).toContain('href="https://example.com"');

      expect(entry.dependencies).toContain("/photos/original.zip");
      expect(entry.dependencies).toContain("/photos/detail.jpg");
    });

    it("bakes a new version when a linked file changes", async function () {
      const first = await buildEntry(this.blog, "/photos/Sunset.jpg");

      await folder.write(this.blog.id, "/photos/detail.jpg", "new image data");

      const second = await buildEntry(this.blog, "/photos/Sunset.jpg");

      expect(second.exif.ImageDescription).toMatch(
        tokenRegex("/photos/detail\\.jpg")
      );
      expect(second.exif.ImageDescription).not.toEqual(
        first.exif.ImageDescription
      );
    });

    it("leaves a description without links as it was", async function () {
      await folder.writeFrom(
        this.blog.id,
        "/photos/Plain.jpg",
        require("path").join(
          __dirname,
          "../../../converters/img/tests/descriptions/described.jpg"
        )
      );

      const entry = await buildEntry(this.blog, "/photos/Plain.jpg");

      expect(entry.exif.ImageDescription).toEqual(
        'Sunset at <strong>Point Reyes</strong>, by <a href="https://ann.example">Ann</a><br>IMG_2041_final_v2'
      );
    });
  });

  it("leaves links which only work on the page's own domain", async function () {
    await folder.write(this.blog.id, "/icons.svg", "<svg></svg>");
    await folder.write(this.blog.id, "/file.pdf", "pdf data");
    await folder.write(
      this.blog.id,
      "/Post.html",
      '<p><svg><use href="/icons.svg#a"></use></svg><a href="/file.pdf" download="Report.pdf">Save</a><a href="/file.pdf">Open</a></p>'
    );

    const { html } = await buildEntry(this.blog, "/Post.html");

    expect(html).toContain('href="/icons.svg#a"');
    expect(html).toContain('href="/file.pdf" download="Report.pdf"');
    expect(html).toMatch(tokenRegex("/file\\.pdf"));
  });

  it("leaves non-matching/ENOENT links untouched", async function () {
    const path = "/Hello.txt";
    const contents = "[Missing](missing.pdf)";

    await folder.write(this.blog.id, path, contents);

    const entry = await buildEntry(this.blog, path);

    expect(entry.html).toContain('href="/missing.pdf"');
    expect(entry.html).not.toContain(BLOT_CDN_TOKEN);
  });

  it("leaves internal .html links untouched", async function () {
    const path = "/Hello.txt";
    const contents = "[Other post](other.html)";

    await folder.write(this.blog.id, path, contents);
    await folder.write(this.blog.id, "/other.html", "<p>hi</p>");

    const entry = await buildEntry(this.blog, path);

    expect(entry.html).toContain('href="/other.html"');
    expect(entry.html).not.toContain(BLOT_CDN_TOKEN);
  });

  it("produces a new version when the dependency file's content changes", async function () {
    const path = "/Hello.txt";
    const contents = "![Image](photo.jpg)";

    await folder.write(this.blog.id, path, contents);
    await folder.write(this.blog.id, "/photo.jpg", "version one");

    const entry = await buildEntry(this.blog, path);

    const firstVersion = entry.html.match(/v-([a-f0-9]{8})/)[1];

    await folder.write(this.blog.id, "/photo.jpg", "version two");

    const entry2 = await buildEntry(this.blog, path);

    const secondVersion = entry2.html.match(/v-([a-f0-9]{8})/)[1];

    expect(secondVersion).not.toEqual(firstVersion);
  });

  it("produces the same version for identical content even if the file was rewritten", async function () {
    const path = "/Hello.txt";
    const contents = "![Image](photo.jpg)";

    await folder.write(this.blog.id, path, contents);
    await folder.write(this.blog.id, "/photo.jpg", "same content");

    const entry = await buildEntry(this.blog, path);

    const firstVersion = entry.html.match(/v-([a-f0-9]{8})/)[1];

    await folder.write(this.blog.id, "/photo.jpg", "same content");

    const entry2 = await buildEntry(this.blog, path);

    const secondVersion = entry2.html.match(/v-([a-f0-9]{8})/)[1];

    expect(secondVersion).toEqual(firstVersion);
  });

  it("produces the same version when only the file's mtime changes", async function () {
    const path = "/Hello.txt";
    const contents = "![Image](photo.jpg)";
    const blog = this.blog;

    await folder.write(blog.id, path, contents);
    await folder.write(blog.id, "/photo.jpg", "unchanged content");

    const entry = await buildEntry(blog, path);

    const firstVersion = entry.html.match(/v-([a-f0-9]{8})/)[1];

    // The same content, but a different modified time
    const rewritten = os.tmpdir() + "/folderAssets-mtime-" + blog.id + ".jpg";
    await fs.outputFile(rewritten, "unchanged content");
    await folder.writeFrom(blog.id, "/photo.jpg", rewritten, {
      modified: new Date("2030-01-01").getTime(),
    });
    await fs.remove(rewritten);

    const entry2 = await buildEntry(blog, path);

    const secondVersion = entry2.html.match(/v-([a-f0-9]{8})/)[1];

    expect(secondVersion).toEqual(firstVersion);
  });

  // The version is the token helper/contentVersion gives the file at its
  // local path, whatever its size, so moving the lookup onto storage/folder
  // doesn't change a single folder link
  [
    ["a small file", 1024],
    ["a file hashed as a stream", 300 * 1024],
    ["a file above the hashing limit", 6 * 1024 * 1024],
  ].forEach(function ([label, size]) {
    it("bakes the version contentVersion gives " + label, async function () {
      const contentVersion = require("../../../../helper/contentVersion");
      const blog = this.blog;

      await folder.write(blog.id, "/Hello.txt", "![Image](photo.jpg)");
      await folder.write(blog.id, "/photo.jpg", Buffer.alloc(size, "x"));

      const expected = await contentVersion.fromFolder(
        blog.id,
        "/photo.jpg",
        await folder.stat(blog.id, "/photo.jpg")
      );
      const entry = await buildEntry(blog, "/Hello.txt");

      expect(entry.html).toContain(
        `${BLOT_CDN_TOKEN}/${blog.id}/folder/v-${expected}/photo.jpg`
      );
    });
  });

  it("finds a file ignoring case, preferring the exact name over a sibling differing only by case", async function () {
    const blog = this.blog;

    await folder.write(
      this.blog.id,
      "/Hello.txt",
      "![A](pics/a.png) ![B](PICS/a.png) ![C](pics/B.PNG)"
    );
    await folder.write(this.blog.id, "/pics/a.png", "lowercase folder");
    await folder.write(this.blog.id, "/Pics/a.png", "capitalised folder");
    await folder.write(
      this.blog.id,
      "/pics/b.png",
      "found by its stored spelling"
    );

    const entry = await buildEntry(blog, "/Hello.txt");

    const links = entry.html.match(/\/[^/"]+\/folder\/v-[a-f0-9]{8}\/[^"]*/g);

    expect(links.length).toEqual(3);
    expect(links[0]).toMatch(
      new RegExp("^/" + blog.id + "/folder/v-[a-f0-9]{8}/pics/a\\.png$")
    );
    // Which of the two folders is first in the directory's listing
    expect(links[1]).toMatch(/\/(Pics|pics)\/a\.png$/);
    expect(links[2]).toMatch(
      new RegExp("^/" + blog.id + "/folder/v-[a-f0-9]{8}/pics/b\\.png$")
    );
    expect(entry.dependencies).toContain("/pics/b.png");
  });

  it("bakes a reserved global-static file from the global static directory", async function () {
    const path = "/Hello.txt";
    const contents =
      "![Icon](/icons/search.svg) ![Encoded](/ic%6Fns/search.svg?v=2#a)";

    await folder.write(this.blog.id, path, contents);
    // A same-named file in the blog folder must not win over the global one.
    await folder.write(this.blog.id, "/icons/search.svg", "blog file");

    const entry = await buildEntry(this.blog, path);

    const version = require("../../../../blog/lib/staticVersion").staticVersion(
      "/icons/search.svg"
    );

    expect(entry.html).toContain(
      `src="${BLOT_CDN_TOKEN}/icons/search.svg?version=${version}"`
    );
    // A link with a query of its own keeps it as written
    expect(entry.html).toContain(
      `src="${BLOT_CDN_TOKEN}/icons/search.svg?v=2#a"`
    );
    expect(entry.html).not.toContain("/folder/v-");
  });

  it("falls back to the blog folder when a reserved path isn't in the global static directory", async function () {
    const path = "/Hello.txt";
    const contents =
      "![Font icon](fonts/icon.png) ![Missing](/katex/missing.png)";

    await folder.write(this.blog.id, path, contents);
    await folder.write(this.blog.id, "/fonts/icon.png", "blog file");

    const entry = await buildEntry(this.blog, path);

    expect(entry.html).toMatch(tokenRegex("/fonts/icon\\.png"));
    expect(entry.html).toContain('src="/katex/missing.png"');
    expect(entry.dependencies).toContain("/fonts/icon.png");
    expect(entry.dependencies).toContain("/katex/missing.png");
  });

  it("doesn't let a reserved-looking path escape the global static directory", async function () {
    const path = "/Hello.txt";

    await folder.write(this.blog.id, path, "![Up](/icons/../layout.css)");

    const entry = await buildEntry(this.blog, path);

    // layout.css exists in the global static directory, but not under a
    // reserved prefix, and there is no such file in the blog folder.
    expect(entry.html).not.toContain(BLOT_CDN_TOKEN);
  });

  it("is not optional, so it runs for blogs without a stored folderAssets plugin entry", function () {
    const plugins = require("../../index");

    expect(plugins.list.folderAssets.optional).toBe(false);
  });

  it("bakes poster and srcset candidates and records them as dependencies", async function () {
    const path = "/Hello.txt";
    const contents =
      '<video poster="/poster.jpg"></video>\n\n' +
      '<img src="/a.jpg" srcset="/a.jpg 1x, /a2.jpg 2x">';

    await folder.write(this.blog.id, path, contents);
    for (const file of ["/poster.jpg", "/a.jpg", "/a2.jpg"]) {
      await folder.write(this.blog.id, file, "data " + file);
    }

    const entry = await buildEntry(this.blog, path);

    expect(entry.html).toMatch(
      new RegExp(
        `poster="${BLOT_CDN_TOKEN}/[^/"]+/folder/v-[a-f0-9]{8}[^"]*/poster\\.jpg"`
      )
    );
    expect(entry.html).toMatch(
      new RegExp(`srcset="[^"]*/a\\.jpg [^"]*1x, [^"]*/a2\\.jpg 2x"`)
    );
    expect(entry.dependencies).toContain("/poster.jpg");
    expect(entry.dependencies).toContain("/a2.jpg");
    expect(entry.dependencies.length).toEqual(new Set(entry.dependencies).size);
  });

  it("only treats whole path segments as reserved (/fontsFoo is a normal folder)", async function () {
    const path = "/Hello.txt";

    await folder.write(this.blog.id, path, "![Pic](/fontsFoo/pic.png)");
    await folder.write(this.blog.id, "/fontsFoo/pic.png", "blog file");

    const entry = await buildEntry(this.blog, path);

    expect(entry.html).toMatch(tokenRegex("/fontsFoo/pic\\.png"));
  });

  it("bakes absolute URLs on the blog's own host, and leaves other hosts alone", async function () {
    const config = require("../../../../config");
    const path = "/Hello.txt";
    const own = `https://${this.blog.handle}.${config.host}`;
    const contents = `![Own](${own}/photo.jpg) ![Other](https://example.org/photo.jpg)`;

    await folder.write(this.blog.id, path, contents);
    await folder.write(this.blog.id, "/photo.jpg", "fake image data");

    const entry = await buildEntry(this.blog, path);

    expect(entry.html).toMatch(tokenRegex("/photo\\.jpg"));
    expect(entry.html).not.toContain(own);
    expect(entry.html).toContain('src="https://example.org/photo.jpg"');
    expect(entry.dependencies).toContain("/photo.jpg");
  });

  it("bakes a link to the entry's own file but doesn't record it as a dependency", async function () {
    const path = "/Hello.txt";

    await folder.write(
      this.blog.id,
      path,
      "[Source](Hello.txt) [Other](other.pdf)"
    );
    await folder.write(this.blog.id, "/other.pdf", "pdf");

    const entry = await buildEntry(this.blog, path);

    expect(entry.html).toMatch(tokenRegex("/Hello\\.txt"));
    expect(entry.dependencies).not.toContain("/Hello.txt");
    expect(entry.dependencies).toContain("/other.pdf");
  });

  it("resolves entry-relative poster and srcset paths before baking", async function () {
    const path = "/posts/Hello.txt";
    const contents =
      '<video poster="movie.jpg"></video><img src="/posts/a.jpg" srcset="small.jpg 1x, ../big.jpg 2x">';

    await folder.write(this.blog.id, path, contents);
    await folder.write(this.blog.id, "/posts/movie.jpg", "m");
    await folder.write(this.blog.id, "/posts/small.jpg", "s");
    await folder.write(this.blog.id, "/big.jpg", "b");
    await folder.write(this.blog.id, "/posts/a.jpg", "a");

    const entry = await buildEntry(this.blog, path);

    expect(entry.html).toMatch(
      new RegExp('poster="' + tokenRegex("/posts/movie\\.jpg").source)
    );
    expect(entry.html).toMatch(tokenRegex("/posts/small\\.jpg 1x"));
    expect(entry.html).toMatch(tokenRegex("/big\\.jpg 2x"));
    expect(entry.dependencies).toContain("/posts/movie.jpg");
    expect(entry.dependencies).toContain("/posts/small.jpg");
    expect(entry.dependencies).toContain("/big.jpg");
  });

  it("records a missing file's path as authored, for the case-insensitive dependents key", async function () {
    const path = "/Hello.txt";

    await folder.write(this.blog.id, path, "![Pic](/Photo.JPG)");

    const entry = await buildEntry(this.blog, path);

    expect(entry.html).toContain(
      `src="${BLOT_CDN_TOKEN}/${this.blog.id}/folder/v-pending/Photo.JPG"`
    );
    expect(entry.dependencies).toContain("/Photo.JPG");
  });

  it("bakes a missing image in src, poster and srcset as a pending CDN URL", async function () {
    const path = "/posts/Hello.txt";
    const pending = (file) =>
      `${BLOT_CDN_TOKEN}/${this.blog.id}/folder/v-pending${file}`;
    const contents =
      '<video poster="still.png"></video>\n\n' +
      '<img src="/a%20b.jpg?w=1#top" loading="lazy" srcset="/here.jpg 1x, /gone.webp 2x">';

    await folder.write(this.blog.id, path, contents);
    await folder.write(this.blog.id, "/here.jpg", "here");

    const entry = await buildEntry(this.blog, path);

    expect(entry.html).toContain(`poster="${pending("/posts/still.png")}"`);
    expect(entry.html).toContain(`src="${pending("/a%20b.jpg")}?w=1#top"`);
    expect(entry.html).toContain('loading="lazy"');
    expect(entry.html).toMatch(
      new RegExp(
        'srcset="' +
          tokenRegex("/here\\.jpg 1x").source +
          ", " +
          pending("/gone.webp") +
          ' 2x"'
      )
    );
    expect(entry.dependencies).toContain("/posts/still.png");
    expect(entry.dependencies).toContain("/a b.jpg");
    expect(entry.dependencies).toContain("/gone.webp");
  });

  it("leaves a missing image in an href, a missing non-image and a dot segment on the blog's domain", async function () {
    const path = "/Hello.txt";
    const contents =
      '<a href="/big.jpg">Big</a> <video src="/clip.mp4"></video> <img src="/.hidden/pic.jpg">';

    await folder.write(this.blog.id, path, contents);

    const entry = await buildEntry(this.blog, path);

    expect(entry.html).toContain('href="/big.jpg"');
    expect(entry.html).toContain('src="/clip.mp4"');
    expect(entry.html).toContain('src="/.hidden/pic.jpg"');
    expect(entry.html).not.toContain(BLOT_CDN_TOKEN);
  });

  it("leaves another host's network-path image and a generated asset as written", async function () {
    const path = "/Hello.txt";
    const contents =
      '<img src="//images.example.org/photo.jpg" srcset="//images.example.org/big.jpg 2x">' +
      '<video poster="//images.example.org/still.png"></video>' +
      '<img src="/_assets/doc/image1.png"> <img src="/_Image_Cache/x.jpg">';

    await folder.write(this.blog.id, path, contents);

    const entry = await buildEntry(this.blog, path);

    expect(entry.html).toContain('src="//images.example.org/photo.jpg"');
    expect(entry.html).toContain('srcset="//images.example.org/big.jpg 2x"');
    expect(entry.html).toContain('poster="//images.example.org/still.png"');
    expect(entry.html).toContain('src="/_assets/doc/image1.png"');
    expect(entry.html).toContain('src="/_Image_Cache/x.jpg"');
    expect(entry.html).not.toContain(BLOT_CDN_TOKEN);
  });

  it("decodes the path of a missing poster and srcset file before recording it as a dependency", async function () {
    const path = "/Hello.txt";
    const contents =
      '<video poster="/my%20pic.jpg"></video>\n\n' +
      '<img src="/a.jpg" srcset="/a.jpg 1x, /big%20pic.jpg 2x, /50%zz.jpg 3x">';

    await folder.write(this.blog.id, path, contents);

    const entry = await buildEntry(this.blog, path);

    expect(entry.dependencies).toContain("/my pic.jpg");
    expect(entry.dependencies).toContain("/big pic.jpg");
    // a value which can't be decoded is recorded unchanged
    expect(entry.dependencies).toContain("/50%zz.jpg");
    expect(entry.dependencies).not.toContain("/my%20pic.jpg");
  });

  describe("bakeHTML (front matter markup overrides)", function () {
    const bakeHTML = require("../index").bakeHTML;

    it("bakes a string and returns the dependencies, leaving an untouched string as it was", async function () {
      await folder.write(this.blog.id, "/photo.jpg", "fake image data");

      const options = {
        blogID: this.blog.id,
        handle: this.blog.handle,
        domain: this.blog.domain,
        path: "/Hello.txt",
      };

      const baked = await bakeHTML(
        '<p><img src="/photo.jpg"> <a href="/missing%20one.pdf">x</a></p>',
        options
      );

      expect(baked.html).toMatch(tokenRegex("/photo\\.jpg"));
      expect(baked.dependencies).toContain("/photo.jpg");
      expect(baked.dependencies).toContain("/missing one.pdf");

      const untouched = "<p>Hello<br>there</p>";

      expect((await bakeHTML(untouched, options)).html).toEqual(untouched);
    });

    it("bakes teaser and teaserBody set by front matter and records their dependencies", async function () {
      const path = "/Hello.md";
      const contents =
        "---\n" +
        "teaser: '<img src=\"/photo.jpg\">'\n" +
        'teaserBody: \'<a href="/photo.jpg">Photo</a> <a href="/later.pdf">Later</a>\'\n' +
        "---\n\n" +
        "Body text";

      await folder.write(this.blog.id, path, contents);
      await folder.write(this.blog.id, "/photo.jpg", "fake image data");

      const entry = await buildEntry(this.blog, path);

      expect(entry.teaser).toMatch(tokenRegex("/photo\\.jpg"));
      expect(entry.teaserBody).toMatch(tokenRegex("/photo\\.jpg"));
      expect(entry.teaserBody).toContain('href="/later.pdf"');
      expect(entry.dependencies).toContain("/photo.jpg");
      expect(entry.dependencies).toContain("/later.pdf");
    });
  });

  it("percent-encodes the baked path so a space doesn't split a srcset candidate", async function () {
    const {
      parseSrcset,
    } = require("../../../../blog/render/replaceFolderLinks/shared");
    const path = "/Hello.txt";
    const contents =
      '<img src="/my pic.jpg" srcset="/my%20pic.jpg 1x, /big%20pic.jpg 2x">';

    await folder.write(this.blog.id, path, contents);
    await folder.write(this.blog.id, "/my pic.jpg", "small");
    await folder.write(this.blog.id, "/big pic.jpg", "big");

    const entry = await buildEntry(this.blog, path);

    const srcset = entry.html.match(/srcset="([^"]*)"/)[1];
    const candidates = parseSrcset(srcset);

    expect(candidates.length).toEqual(2);
    expect(candidates[0].url).toMatch(tokenRegex("/my%20pic\\.jpg$"));
    expect(candidates[0].descriptor).toEqual("1x");
    expect(candidates[1].url).toMatch(tokenRegex("/big%20pic\\.jpg$"));
    expect(candidates[1].descriptor).toEqual("2x");
    expect(entry.html).toMatch(
      new RegExp('src="' + tokenRegex("/my%20pic\\.jpg").source + '"')
    );
    expect(entry.dependencies).toContain("/my pic.jpg");
    expect(entry.dependencies).toContain("/big pic.jpg");
  });

  it("keeps an encoded '#' or '?' in a file name part of the path", async function () {
    const path = "/Hello.txt";

    await folder.write(
      this.blog.id,
      path,
      `<img src="/it's%20%231%3F.jpg?w=1#top">`
    );
    await folder.write(this.blog.id, "/it's #1?.jpg", "image");

    const entry = await buildEntry(this.blog, path);

    expect(entry.html).toMatch(
      tokenRegex('/it%27s%20%231%3F\\.jpg\\?w=1#top"')
    );
    expect(entry.dependencies).toContain("/it's #1?.jpg");
  });

  it("re-bakes an already-baked encoded srcset, keeping a missing file's path encoded", async function () {
    const path = "/Hello.txt";
    const baked = (file) =>
      `${BLOT_CDN_TOKEN}/${this.blog.id}/folder/v-deadbeef${file}`;
    const contents = `<img srcset="${baked("/my%20pic.jpg")} 2x, ${baked("/gone%20pic.jpg")} 1x">`;

    await folder.write(this.blog.id, path, contents);
    await folder.write(this.blog.id, "/my pic.jpg", "small");

    const entry = await buildEntry(this.blog, path);

    expect(entry.html).toMatch(
      new RegExp(
        'srcset="' +
          tokenRegex("/my%20pic\\.jpg 2x").source +
          ", " +
          `${BLOT_CDN_TOKEN}/${this.blog.id}/folder/v-pending/gone%20pic\\.jpg 1x"`
      )
    );
    expect(entry.html).not.toContain("v-deadbeef");
    expect(entry.dependencies).toContain("/my pic.jpg");
    expect(entry.dependencies).toContain("/gone pic.jpg");
  });
  it("re-bakes an already-baked encoded srcset, keeping a missing file's path encoded (baked before #2695)", async function () {
    const path = "/Hello.txt";
    const baked = (file) =>
      `${BLOT_CDN_TOKEN}/folder/v-deadbeef/${this.blog.id}${file}`;
    const contents = `<img srcset="${baked("/my%20pic.jpg")} 2x, ${baked("/gone%20pic.jpg")} 1x">`;

    await folder.write(this.blog.id, path, contents);
    await folder.write(this.blog.id, "/my pic.jpg", "small");

    const entry = await buildEntry(this.blog, path);

    expect(entry.html).toMatch(
      new RegExp(
        'srcset="' +
          tokenRegex("/my%20pic\\.jpg 2x").source +
          ", " +
          `${BLOT_CDN_TOKEN}/${this.blog.id}/folder/v-pending/gone%20pic\\.jpg 1x"`
      )
    );
    expect(entry.html).not.toContain("v-deadbeef");
    expect(entry.dependencies).toContain("/my pic.jpg");
    expect(entry.dependencies).toContain("/gone pic.jpg");
  });
  describe("entry metadata", function () {
    it("is left as written, so templates can build URLs from it", async function () {
      await folder.write(this.blog.id, "/cover.jpg", "cover");
      await folder.write(
        this.blog.id,
        "/Hello.txt",
        "Image: /cover.jpg\n\nBody"
      );

      const entry = await buildEntry(this.blog, "/Hello.txt");

      expect(entry.metadata.Image).toEqual("/cover.jpg");
    });
  });
});
