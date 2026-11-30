const config = require("config");
const express = require("express");
const Export = express.Router();
const archiver = require("archiver");
const blogExport = require("export");
const BLOT_CDN_TOKEN = require("blog/render/replaceFolderLinks/cdnToken");

Export.get("/", function (req, res) {
  res.locals.breadcrumbs.add("Export");
  res.render("dashboard/site/export");
});

Export.get("/download", async function (req, res, next) {
  const controller = new AbortController();
  const hangUp = () => controller.abort();

  let data;

  // Read from Redis before any header is set or byte is piped, so an
  // outage can still become an error page rather than a truncated zip
  try {
    data = await blogExport.collect(req.blog.id);
  } catch (err) {
    return next(err);
  }

  const archive = archiver("zip", { zlib: { level: 9 } });

  archive.on("error", function (err) {
    console.log("Error while sending zip file to the user", err);
    res.destroy();
  });

  res.setHeader(
    "Content-Disposition",
    `attachment; filename=${req.blog.handle}-export.zip`
  );
  res.setHeader("Content-Type", "application/zip");
  res.once("close", hangUp);
  archive.pipe(res);

  try {
    await blogExport.write(req.blog.id, archive, {
      data,
      signal: controller.signal,
    });
    await archive.finalize();
  } catch (err) {
    // The zip is already on its way: cut it off rather than end it cleanly,
    // so it can't be mistaken for a whole one
    console.log("Error while sending zip file to the user", err);
    archive.abort();
    res.destroy();
  } finally {
    res.removeListener("close", hangUp);
  }
});

const Entries = require("models/entries");
const mustache = require("mustache");
const moment = require("moment");

require("moment-timezone");

// A Redis outage rejects, rather than exporting an empty blog
const loadEntries = (blogID) => {
  return Entries.getAll(blogID, { rejectOnOutage: true });
};

Export.get("/wordpress", async function (req, res, next) {
  try {
    const allEntries = await loadEntries(req.blog.id);

    allEntries.forEach((entry, index) => {
      entry.absoluteURL =
        req.blog.pretty.url +
        entry.url.split("/").map(encodeURIComponent).join("/");

      entry.xmlDate = moment
        .utc(entry.dateStamp)
        .tz(req.blog.timeZone)
        .format("ddd, DD MMM YYYY HH:mm:ss ZZ");
      // Stored HTML has build-time-baked %%BLOT_CDN%% links (see
      // app/build/plugins/folderAssets); this path bypasses
      // blog/render/middleware.js, which normally resolves them.
      entry.xmlBody = entry.body.split(BLOT_CDN_TOKEN).join(config.cdn.origin);

      entry.tags = entry.tags.map((tag) => {
        return { tag };
      });
    });

    const locals = {
      blog: req.blog,
      blogURL: req.blog.pretty.url,
      handle: req.blog.handle,
      allEntries,
      updatedXmlDate: allEntries.length
        ? allEntries[0].xmlDate
        : moment().format("ddd, DD MMM YYYY HH:mm:ss ZZ"),
    };

    const result = mustache.render(XML, locals);

    // the response should initiate a download of the XML file
    res.setHeader(
      "Content-Disposition",
      `attachment; filename=${req.blog.handle}-export.xml`
    );
    res.setHeader("Content-Type", "application/xml");
    res.send(result);
  } catch (err) {
    next(err);
  }
});

const XML = `
<?xml version="1.0" encoding="UTF-8" ?>
<rss version="2.0"
  xmlns:excerpt="http://wordpress.org/export/1.2/excerpt/"
  xmlns:content="http://purl.org/rss/1.0/modules/content/"
  xmlns:wfw="http://wellformedweb.org/CommentAPI/"
  xmlns:dc="http://purl.org/dc/elements/1.1/"
  xmlns:wp="http://wordpress.org/export/1.2/"
>
<channel>
  <title><![CDATA[ {{{blog.title}}}]]></title>
  <link>{{{blogURL}}}</link>
  <description><![CDATA[ {{{title}}} ]]></description>
  <pubDate>{{updatedXmlDate}}</pubDate>
  <language>en-US</language>
  <wp:wxr_version>1.2</wp:wxr_version>
  <wp:base_site_url>{{{blogURL}}}</wp:base_site_url>
  <wp:base_blog_url>{{{blogURL}}}</wp:base_blog_url>
  <wp:author>
    <wp:author_id>1</wp:author_id>
    <wp:author_login><![CDATA[{{{handle}}}]]></wp:author_login>
    <wp:author_display_name><![CDATA[{{{title}}}]]></wp:author_display_name>
  </wp:author>
  {{#allEntries}}
  <item> 
    <title><![CDATA[ {{{title}}} ]]></title>
    <link>{{{absoluteURL}}}</link>
    <pubDate>{{xmlDate}}</pubDate>
    <wp:post_date>{{xmlDate}}</wp:post_date>
    <dc:creator><![CDATA[ {{{blog.title}}}]]></dc:creator>
    <guid isPermaLink="true">{{{absoluteURL}}}</guid>
    <description></description>    
    <content:encoded><![CDATA[ {{{xmlBody}}} ]]></content:encoded>
    <wp:post_name><![CDATA[{{name}}]]></wp:post_name>
    <wp:post_type><![CDATA[post]]></wp:post_type>
    <wp:status><![CDATA[publish]]></wp:status>
    {{#tags}}
    <category domain="category" nicename="{{tag}}"><![CDATA[{{tag}}]]></category>
    <category domain="post_tag" nicename="{{tag}}"><![CDATA[{{tag}}]]></category>
    {{/tags}}
  </item>
  {{/allEntries}}
</channel>
</rss>
`;

module.exports = Export;
