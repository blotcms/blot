Dashboard imports
-----------------

Importers are run through a site's dashboard, not invoked directly as command-line
scripts. Open the site's dashboard, select Import, choose the source platform,
and upload the export file or enter the site's address. The result is a ZIP of
Markdown files and their images to download and put in the site's folder.

Sources (sources/<name>/):

  wordpress    WordPress XML export (WXR)
  squarespace  Squarespace's WordPress XML export, through the WordPress converter
  substack     Substack export zip: posts.csv and posts/<id>.html (the subscriber
               list in the same zip is never read)
  dev-to       DEV export zip: articles.json (the comments in the same zip are
               never read), or articles.json on its own. The Markdown of each
               article is converted to HTML by pandoc in the sandbox
               (helper/markdown_html.js) for the stages that follow
  hashnode     Hashnode export (JSON, { posts: [...] }); contentMarkdown is
               converted like DEV's (helper/markdown_html.js)
  ghost        Ghost JSON export, with the site's address for __GHOST_URL__
  flickr       Flickr data export zips (JSON and photos), one or several, each up
               to 5 GB (large uploads, below): photo_<id>.json and albums.json
               found in any of the zips, and each public photo's file by the
               id in its name; private, friends and family photos and videos
               are never read
  instagram    Instagram "Download your information" zips (JSON), one or
               several, each up to 5 GB (large uploads, below): posts_*.json, or
               media.json in the 2020 layout, found in any of the zips, and the
               images they name, read a few posts at a time and re-encoded in
               the sandbox (helper/local_images.js); stories, reels, messages
               and videos are never read
  threads      Threads export zips (Meta's "Download your information", JSON),
               one or several, each up to 5 GB (large uploads, below):
               threads/threads_and_replies.json, found in any of the zips, and
               the images its posts name, read and re-encoded as Instagram's
               are (helper/meta_export.js is shared with that importer);
               replies, likes, followers and videos are never read
  linkedin     LinkedIn "Get a copy of your data" zip: only the articles in
               Articles/Articles/*.html, read by the sandbox's
               "linkedin-article" reader (the CSVs in the same zip are never
               read)
  medium       Medium export zip: posts/*.html, read by the sandbox's
               "medium-post" reader
  movable-type Movable Type or Typepad export: one .txt file (or a zip of it) of
               entries with BODY, EXTENDED BODY, EXCERPT and tags; comments and
               pings are never read, and there is no permalink
  x            X (Twitter) archive zips, one or several, each up to 5 GB (large
               uploads, below): data/tweets*.js and data/account.js, and the
               photos in data/tweets_media that the tweets name, read a few
               tweets at a time (helper/archive_images.js) and re-encoded in
               the sandbox; a photo the archive lacks is linked for the import
               to download; videos are linked, never read
  letterboxd   Letterboxd export zip, or its reviews.csv: only the films with a
               review are imported (the diary, ratings and watchlist are never read)
  day-one      Day One JSON export zip: <journal>.json, one for each journal, and
               photos/<md5>.<type>; an entry's Markdown is used as it is, its
               dayone-moment:// photos re-encoded in the sandbox
               (helper/local_images.js) and put where the text had them; videos,
               audio, PDFs, locations and weather are never read
  write-as     Write.as or WriteFreely JSON export (User + Blogs + Posts): each
               blog's posts, and the posts in no blog as drafts; the Markdown
               is rendered to HTML by helper/markdown_to_html.js so images are
               downloaded like any other source's
  bear-blog    Bear Blog CSV export (one row per post or page, Markdown
               content), through helper/markdown_to_html.js
  buttondown   Buttondown's export from the Emails page: a zip of a CSV of
               the emails and a Markdown file of each one's body (matched by
               slug, id or secondary_id), or the CSV or JSON alone, through
               helper/markdown_to_html.js. Built from the documentation, not a
               real export, so columns are found by name; an email that isn't
               public or has no publish date becomes a draft
  tumblr       Tumblr's public v1 API (<blog>/api/read/json), which needs no key
  tumblr-export  Tumblr's own export zips, for a private or deleted blog:
               posts/html/<id>.html, read by the sandbox's "tumblr-export-post"
               reader, and the images in media/, re-encoded in the sandbox
               (helper/local_images.js) and put where the page had them;
               conversations/ (private messages) is never opened
  blogger      Blogger Atom backup
  arena        A public Are.na channel, through Are.na's API
  goodreads    Goodreads library export (goodreads_library_export.csv): only the
               books with a review are imported; private notes are never read
  feed         RSS, Atom or JSON Feed, by address or upload, or the feed.json
               in a Micro.blog archive (.bar)

Each source turns what it reads into entries and hands them to
helper/import_entries.js, which downloads images, PDFs and audio, converts the
HTML to Markdown and writes the files. Uploaded archives are read in the
sandbox (helper/read_zip.js), and HTML from an export is parsed only in the
sandbox's parse-html job (helper/html_assets.js), never in Node.

Upload importers share upload_router.js. Most take one file of up to 30 MB, the
most the dashboard parses in one request, and are called with its path:
run(path, job, options). An importer whose exports are bigger opts in with
`large: true`:

  uploadRouter({ slug, label, extensions: [".zip"], large: true,
                 run: (archives, job, options) => promise })

Its form (see views/dashboard/import/instagram.html) uploads one or more zips,
each of up to 5 GB (imports.IMPORTER_MAX_SIZE) and at most 20 of them
(imports.IMPORTER_MAX_FILES), a piece at a time into the bucket with the browser
script app/views/js/chunked-upload.js, which the Blot export's restore page
uses too (export/imports.js, helper/uploads_router.js), and then posts the form
once with each upload's ID as uploadID. The form must have `data-chunked-upload`,
`data-upload-url="{{{uploadURL}}}"` and the other data- attributes that page
shows, a file input with `multiple`, and the progress element. The limits keep
the unit's temporary disk in bounds: the import's output and then its ZIP are
written there.

archives is an array of opened Archive objects (helper/archive.js, which is
export/restore/archive.js), one for each zip, in the order they were chosen. The
zips are streamed from the bucket and never held in memory or on disk whole:

  archive.names(prefix)            the names under prefix ("" is every file)
  archive.has(name)
  archive.buffer(name, maxBytes)   one small file, whole
  archive.json(name, fallback)     a small JSON file, parsed
  archive.each(names, fn)          fn(name, localPath) for each, in batches;
                                   the temporary file goes after fn

Read the files you want a batch at a time, and call lifecycle.check() between
them so that cancelling the import works. The upload and its record are deleted
once the import has finished or failed (the daily sweep in export/imports.js
removes any that are left).

request.js is the form at the top of the Import page that asks the maintainer to
import a site by hand.

A source whose text is plain, not HTML (a caption, a tweet), turns it into
HTML with helper/plain_text.js, so Markdown characters in it stay as written.

Adding an importer
------------------

A new importer isn't finished until it is documented. Each one needs:

  - sources/<name>/index.js, router.js and tests/index.js, a line in index.js
    (the router), its label in folder.js and its slug in tests/pages.js
  - its form, app/views/dashboard/import/<name>.html, and its tile on the
    Import page (app/views/dashboard/import/index.html)
  - its logo, app/views/images/configure/<name>.svg
  - its guide, app/views/how/configure/import/<name>.html: how to export from
    the source, how to run the importer, and what is imported and left out.
    Its card goes in app/views/how/import_list.html, which every guide lists.
  - a tools page, app/views/how/tools/<category>/<name>.html, that says the
    importer exists and links to the guide, unless the source is a platform
    people publish a site on instead of Blot (WordPress, Medium, Substack,
    Ghost, Squarespace, Tumblr, Blogger, Micro.blog): the tools pages are for
    tools people use alongside their site, never for competitors. If the source already has one
    (X has one for embeds), add an "Import your posts" section to it instead.
    A new page needs its icon in app/views/how/tools/icons/<name>.png (or
    .svg), or the documentation build fetches one from the source's site.
  - a line in the list above.
