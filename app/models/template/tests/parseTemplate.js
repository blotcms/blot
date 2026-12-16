describe("parseTemplate", function () {
  require("./setup")({ createTemplate: true });

  const parseTemplate = require("../parseTemplate");

  it("parses an empty template", function () {
    const template = "";
    const result = parseTemplate(template);
    expect(result).toEqual({ partials: {}, retrieve: {} });
  });

  it("parses partials from a template", function () {
    const template = `{{> foo}}`;
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: { foo: null },
      retrieve: {},
    });
  });

  it("parses locals to retrieve from a template", function () {
    const template = `{{folder}}`; // folder is on the whitelist of variables
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: { folder: true },
    });
  });

  it("retrieves light_or_dark and the local passed to it", function () {
    const template = `{{#light_or_dark}}{{background_color}}{{/light_or_dark}}`;
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: { light_or_dark: true, background_color: true },
    });
  });

  it("includes locals that cannot be retrieved from a template", function () {
    const template = `{{xyz}}`; // not on the whitelist of variables
    const result = parseTemplate(template);
    expect(result).toEqual({ partials: {}, retrieve: { xyz: true } });
  });

  it("captures the root local used", function () {
    const template = `{{folder.length}}`; // folder is on the whitelist of variables
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: { folder: { length: true } },
    });
  });

  it("handles deeper nesting", function () {
    const template = `{{folder.subfolder.property}}`; // folder is on the whitelist
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: { folder: { subfolder: { property: true } } },
    });
  });

  it("handles both root and nested access", function () {
    const template = `{{folder}}{{folder.length}}`; // folder is on the whitelist
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: { folder: { length: true } },
    });
  });

  it("projects fields from allEntries section access", function () {
    const template = `{{#allEntries}}{{title}}{{/allEntries}}`;
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: { allEntries: { fields: { title: true } } },
    });
  });

  it("merges allEntries section field access with direct property access", function () {
    const template = `{{#allEntries}}{{title}}{{/allEntries}}{{allEntries.url}}`;
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: { allEntries: { fields: { title: true, url: true } } },
    });
  });

  it("does not treat allEntries.length as an entry field", function () {
    const template = `{{allEntries.length}}`;
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: { allEntries: { length: true } },
    });
  });

  it("projects the root field for dotted access inside allEntries", function () {
    const template = `{{#allEntries}}{{thumbnail.large}}{{/allEntries}}`;
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: { allEntries: { fields: { thumbnail: true } } },
    });
  });

  it("handles nested sections inside allEntries without leaking nested fields as top-level locals", function () {
    const template = `{{#allEntries}}{{#thumbnail}}{{large}}{{/thumbnail}}{{/allEntries}}`;
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: { allEntries: { fields: { thumbnail: true } } },
    });
  });

  it("handles inverted sections inside allEntries", function () {
    const template = `{{#allEntries}}{{^more}}Read more{{/more}}{{/allEntries}}`;
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: { allEntries: { fields: { more: true } } },
    });
  });

  it("tracks non-system locals in allEntries context", function () {
    const template = `{{#allEntries}}{{siteTitle}}{{/allEntries}}`;
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: {
        allEntries: { fields: { siteTitle: true } },
        siteTitle: true,
      },
    });
  });

  it("tracks camelCase locals in allEntries context", function () {
    const template = `{{#allEntries}}{{publishedAt}}{{/allEntries}}`;
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: {
        allEntries: { fields: { publishedAt: true } },
        publishedAt: true,
      },
    });
  });

  it("tracks non-system locals in nested allEntries field context", function () {
    const template = `{{#allEntries}}{{#thumbnail}}{{siteTitle}}{{/thumbnail}}{{/allEntries}}`;
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: {
        allEntries: { fields: { thumbnail: true } },
        siteTitle: true,
      },
    });
  });

  it("projects fields from all_entries section access", function () {
    const template = `{{#all_entries}}{{title}}{{/all_entries}}`;
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: { all_entries: { fields: { title: true } } },
    });
  });

  it("projects fields from recentEntries section access", function () {
    const template = `{{#recentEntries}}{{title}}{{/recentEntries}}`;
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: { recentEntries: { fields: { title: true } } },
    });
  });

  it("projects fields from recent_entries section access", function () {
    const template = `{{#recent_entries}}{{title}}{{/recent_entries}}`;
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: { recent_entries: { fields: { title: true } } },
    });
  });

  it("projects fields from posts section access", function () {
    const template = `{{#posts}}{{title}}{{/posts}}`;
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: { posts: { fields: { title: true } } },
    });
  });

  it("projects fields from search_results section access", function () {
    const template = `{{#search_results}}{{title}}{{/search_results}}`;
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: { search_results: { fields: { title: true } } },
    });
  });

  it("projects fields from tagged entries access", function () {
    const template = `{{#tagged.entries}}{{title}}{{/tagged.entries}}{{tagged.entries.url}}`;
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: { tagged: { fields: { title: true, url: true } } },
    });
  });

  it("projects fields from archives entries access", function () {
    const template = `{{#archives}}{{#months}}{{#entries}}{{title}}{{/entries}}{{/months}}{{/archives}}{{archives.months.entries.url}}`;
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: { archives: { fields: { title: true, url: true } } },
    });
  });

  it("projects fields from latestEntry section and property access", function () {
    const template = `{{#latestEntry}}{{title}}{{/latestEntry}}{{latestEntry.url}}`;
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: { latestEntry: { fields: { title: true, url: true } } },
    });
  });

  it("projects fields from latest_entry section access", function () {
    const template = `{{#latest_entry}}{{title}}{{/latest_entry}}`;
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: { latest_entry: { fields: { title: true } } },
    });
  });

  it("records a heavy field referenced under an ordinary entry predicate", function () {
    const template = `{{#posts}}{{#first}}{{{html}}}{{/first}}{{/posts}}`;
    const result = parseTemplate(template);
    expect(result.retrieve.posts).toEqual({
      fields: { first: true, html: true },
    });
  });

  it("records a heavy field under a nested predicate but not a light one", function () {
    const template = `{{#allEntries}}{{#thumbnail}}{{large}}{{{teaser}}}{{/thumbnail}}{{/allEntries}}`;
    const result = parseTemplate(template);
    // `large` stays attributed to `thumbnail`; `teaser` is heavy so it is
    // recorded on the entry (it resolves from the parent at render time).
    expect(result).toEqual({
      partials: {},
      retrieve: { allEntries: { fields: { thumbnail: true, teaser: true } } },
    });
  });

  it("does not leak a heavy field under a predicate to the top level", function () {
    const template = `{{#allEntries}}{{^more}}{{{teaserBody}}}{{/more}}{{/allEntries}}`;
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: { allEntries: { fields: { more: true, teaserBody: true } } },
    });
  });

  it("recognises an entry list resolved through an outer section", function () {
    const template = `{{#posts}}{{title}}{{/posts}}{{#show}}{{#posts}}{{{html}}}{{/posts}}{{/show}}`;
    const result = parseTemplate(template);
    expect(result.retrieve.posts).toEqual({
      fields: { title: true, html: true },
    });
  });

  it("recognises tagged.entries resolved through an outer section", function () {
    const template = `{{#show}}{{#tagged.entries}}{{{body}}}{{/tagged.entries}}{{/show}}`;
    const result = parseTemplate(template);
    expect(result.retrieve.tagged).toEqual({ fields: { body: true } });
  });

  it("does not treat an explicit dotted lookup as the root entry list", function () {
    // {{#author.posts}} iterates the `posts` property of `author`, not the
    // root posts retriever - it must not add retrieve.posts.
    const template = `{{#author.posts}}{{title}}{{/author.posts}}`;
    const result = parseTemplate(template);
    expect(result.retrieve.posts).toBeUndefined();
  });

  it("does not treat a dotted lookup under an outer section as the root list", function () {
    const template = `{{#show}}{{#author.posts}}{{{html}}}{{/author.posts}}{{/show}}`;
    const result = parseTemplate(template);
    expect(result.retrieve.posts).toBeUndefined();
  });

  it("sees through encode_xml when projecting entry fields", function () {
    const template = `{{#recent_entries}}{{title}}{{#encode_xml}}{{{body}}}{{/encode_xml}}{{/recent_entries}}`;
    const result = parseTemplate(template);
    expect(result.retrieve.recent_entries).toEqual({
      fields: { title: true, body: true },
    });
  });

  it("sees through nested transparent helpers when projecting entry fields", function () {
    const template = `{{#posts}}{{#absolute_urls}}{{#encode_xml}}{{{html}}}{{/encode_xml}}{{/absolute_urls}}{{/posts}}`;
    const result = parseTemplate(template);
    expect(result.retrieve.posts).toEqual({ fields: { html: true } });
  });

  it("does not record a transparent helper name as an entry field", function () {
    const template = `{{#allEntries}}{{#encode_xml}}{{{html}}}{{/encode_xml}}{{/allEntries}}`;
    const result = parseTemplate(template);
    expect(result.retrieve.allEntries).toEqual({ fields: { html: true } });
  });

  it("tracks nested plugin assets", function () {
    const template = `{{{plugin.katex.css}}}`;
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: { plugin: { katex: { css: true } } },
    });
  });

  it("records static CDN targets", function () {
    const template = `{{#cdn}}style.css{{/cdn}}`;
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: { cdn: ["style.css"] },
    });
  });

  it("records static CDN targets with leading slashes", function () {
    const template = `{{#cdn}}/style.css{{/cdn}}`;
    const result = parseTemplate(template);
    expect(result).toEqual({
      partials: {},
      retrieve: { cdn: ["style.css"] },
    });
  });

  it("returns empty array for dynamic CDN targets", function () {
    const template = `{{#cdn}}/images/{{slug}}.png{{/cdn}}`;
    const result = parseTemplate(template);
    expect(result.retrieve.cdn).toEqual([]);
  });

  it("preserves CDN array when both {{cdn}} interpolation and {{#cdn}} sections are present", function () {
    const template = `{{cdn}}/{{#cdn}}style.css{{/cdn}}`;
    const result = parseTemplate(template);
    expect(result.retrieve.cdn).toEqual(["style.css"]);
  });

  it("sets retrieve.cdn to empty array when only {{cdn}} interpolation is present", function () {
    const template = `{{cdn}}`;
    const result = parseTemplate(template);
    expect(result.retrieve.cdn).toEqual([]);
  });
  it("does not fetch the tag listing for an entry's own {{#tagged.x}}", function () {
    const loops = [
      "{{#entries}}{{#tagged.journal}}J{{/tagged.journal}}{{/entries}}",
      "{{#posts}}{{#tagged.journal}}J{{/tagged.journal}}{{/posts}}",
      "{{#posts}}{{#tagged}}T{{/tagged}}{{/posts}}",
      "{{#all_entries}}{{^tagged.journal}}J{{/tagged.journal}}{{/all_entries}}",
      "{{#archives}}{{#months}}{{#entries}}{{#tagged.a}}A{{/tagged.a}}{{/entries}}{{/months}}{{/archives}}",
      "{{#tagged}}{{#entries}}{{#tagged.a}}A{{/tagged.a}}{{/entries}}{{/tagged}}",
      "{{#entry}}{{#tagged.journal}}J{{/tagged.journal}}{{/entry}}",
    ];

    loops.forEach(function (template) {
      const { retrieve } = parseTemplate(template);
      // The outer {{#tagged}} of one template is a real listing, so only
      // check that nothing was recorded for the inner {{#tagged.a}}
      if (template.indexOf("{{#tagged}}{{#entries}}") === 0) {
        expect(retrieve.tagged.a).withContext(template).toBeUndefined();
      } else {
        expect(retrieve.tagged).withContext(template).toBeUndefined();
      }
    });
  });

  it("still fetches the tag listing inside an inverted entry section", function () {
    const result = parseTemplate(
      "{{^entry}}{{#tagged}}{{#entries}}{{title}}{{/entries}}{{/tagged}}{{/entry}}"
    );
    expect(result.retrieve.tagged).toBeDefined();
  });

  it("still fetches the tag listing for {{#tagged.x}} outside an entry loop", function () {
    const result = parseTemplate(
      "{{#tagged.journal}}J{{/tagged.journal}}{{#posts}}{{title}}{{/posts}}"
    );
    expect(result.retrieve.tagged).toEqual({ journal: true });
  });
});
