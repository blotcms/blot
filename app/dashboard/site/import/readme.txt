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
  instagram    Instagram "Download your information" zip (JSON): posts_*.json, or
               media.json in the 2020 layout, and the images they name, which
               are re-encoded in the sandbox (helper/local_images.js); stories,
               reels, messages and videos are never read
  medium       Medium export zip: posts/*.html, read by the sandbox's
               "medium-post" reader
  x            X (Twitter) archive: data/tweets.js on its own, or the zip, of
               which only data/tweets*.js and data/account.js are read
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
