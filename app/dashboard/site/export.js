const config = require("../../config");
const express = require("express");
const Export = express.Router();
const { pipeline } = require("stream/promises");
const job = require("../../export/job");
const moment = require("moment");
const BLOT_CDN_TOKEN = require("../../blog/render/replaceFolderLinks/cdnToken");

const READABLE_PHASES = {
  settings: "Reading settings",
  assets: "Adding images",
  folder: "Adding files",
};

function present(record, handle, base) {
  const finished = record.finishedAt ? new Date(record.finishedAt) : null;

  return Object.assign({}, record, {
    queued: record.state === "queued",
    running: record.state === "running",
    done: record.state === "done",
    failed: record.state === "failed",
    inProgress: record.state === "queued" || record.state === "running",
    phaseLabel: READABLE_PHASES[record.phase] || "Starting",
    sizeLabel: record.size ? prettySize(record.size) : "",
    finishedLabel: finished ? moment(finished).fromNow() : "",
    downloadURL: base + "/export/download/" + record.id,
    filename: filename(handle, record),
  });
}

function prettySize(bytes) {
  if (bytes < 1024 * 1024) return Math.max(1, Math.round(bytes / 1024)) + " KB";
  if (bytes < 1024 * 1024 * 1024)
    return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  return (bytes / (1024 * 1024 * 1024)).toFixed(2) + " GB";
}

function filename(handle, record) {
  const date = moment
    .utc(record.finishedAt || record.queuedAt)
    .format("YYYY-MM-DD");
  return handle + "-export-" + date + ".zip";
}

async function exportsFor(req) {
  const records = await job.list(req.blog.id);
  return records.map((record) =>
    present(record, req.blog.handle, baseFor(req))
  );
}

function baseFor(req) {
  return "/sites/" + req.blog.handle;
}

Export.get("/", async function (req, res, next) {
  try {
    const [exports, estimate] = await Promise.all([
      exportsFor(req),
      job.estimate(req.blog.id),
    ]);

    res.locals.breadcrumbs.add("Export");
    res.locals.exports = exports;
    res.locals.current = exports.find((record) => record.inProgress);
    res.locals.finished = exports.filter((record) => record.done);
    res.locals.slow = estimate.slow;
    res.render("dashboard/site/export");
  } catch (err) {
    next(err);
  }
});

// Queues an export, emailing its owner when it's done if they asked
Export.post("/", async function (req, res, next) {
  try {
    await job.start(req.blog.id, {
      uid: req.user.uid,
      notify: !!(req.body && req.body.notify),
    });
    res.redirect(baseFor(req) + "/export");
  } catch (err) {
    next(err);
  }
});

// The exports, for the page to follow one in progress
Export.get("/status", async function (req, res, next) {
  try {
    res.set("Cache-Control", "no-store");
    res.json({ exports: await exportsFor(req) });
  } catch (err) {
    next(err);
  }
});

// The old link to a zip built while you waited
Export.get("/download", function (req, res) {
  res.redirect(baseFor(req) + "/export");
});

Export.get("/download/:exportID", async function (req, res, next) {
  try {
    const opened = job.validID(req.params.exportID)
      ? await job.open(req.blog.id, req.params.exportID)
      : null;

    if (!opened) return next();

    res.setHeader(
      "Content-Disposition",
      "attachment; filename=" + filename(req.blog.handle, opened.record)
    );
    res.setHeader("Content-Type", "application/zip");
    if (opened.size) res.setHeader("Content-Length", opened.size);

    await pipeline(opened.body, res);
  } catch (err) {
    if (res.headersSent) {
      console.log("Error while sending an export", err);
      res.destroy();
    } else {
      next(err);
    }
  }
});

const Entries = require("../../models/entries");
const mustache = require("mustache");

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
