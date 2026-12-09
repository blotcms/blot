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
  ghost        Ghost JSON export, with the site's address for __GHOST_URL__
  instagram    Instagram "Download your information" zip (JSON): posts_*.json, or
               media.json in the 2020 layout, and the images they name, which
               are re-encoded in the sandbox (helper/local_images.js); stories,
               reels, messages and videos are never read
  medium       Medium export zip: posts/*.html, read by the sandbox's
               "medium-post" reader
  tumblr       Tumblr's public v1 API (<blog>/api/read/json), which needs no key
  blogger      Blogger Atom backup
  arena        A public Are.na channel, through Are.na's API
  feed         RSS, Atom or JSON Feed, by address or upload, or the feed.json
               in a Micro.blog archive (.bar)

Each source turns what it reads into entries and hands them to
helper/import_entries.js, which downloads images, PDFs and audio, converts the
HTML to Markdown and writes the files. Uploaded archives are read in the
sandbox (helper/read_zip.js), and HTML from an export is parsed only in the
sandbox's parse-html job (helper/html_assets.js), never in Node.

Upload importers share upload_router.js. request.js is the form at the top of
the Import page that asks the maintainer to import a site by hand.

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
