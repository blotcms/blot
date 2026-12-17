# Sandbox

Runs jobs on untrusted bytes (images, their metadata, documents pandoc converts, web pages and remote images so far) in an [nsjail](https://github.com/google/nsjail)
jail instead of in the app's Node process, which holds the secrets and the blog
data mount. Design and phases: #2257.

```js
const sandbox = require("sandbox");
const { meta, outputs } = await sandbox.run("metadata", {}, buffer); // or { path }
```

Off unless the host sets `BLOT_SANDBOX=1` in the proxy env file
(`proxy/deploy/proxy.env.example`). Then the deploy gives the unit the flags it
needs (`proxy/deploy/common.sh`), the supervisor starts the broker, and
`config.sandbox.socket` is set. With it unset, as in development and on Amazon
Linux 2, `run` calls the job in-process. With it set `run` fails closed: any
broker error, missing socket or timeout rejects with an Error whose `code`
starts `SANDBOX_`, and it never falls back to in-process.

## Pieces

- `index.js` the client, in the app.
- `jobs/` the job code, which runs in the jail (`jobs/main.js`) or in-process.
- `proxy/unit/sandbox/` the root broker, the table of jobs and the nsjail
  command line (`jail.js`), and the seccomp policy.

## Jobs

- `metadata` format, size and orientation of an image. `metadata`, `thumbnail`,
  `resize` and `to-png` refuse an image of more than 100M pixels (`limitInputPixels`
  in `jobs/encode.js`; sharp's default is 268M, about 1 GiB decoded). That fails
  as an image sharp can't decode does: the job errors, and the caller carries on
  as it does for a corrupt file (no thumbnail; an image left as it was written,
  reported as `IMAGE_OPTIMIZE_FAILED`).
- `thumbnail` the thumbnail sizes of one image, static or animated; one output per size.
  With `accept` (formats and minimum sizes) it first checks the image can be a
  thumbnail and makes none if not, so a candidate costs one jail, not two.
  An animated image costs every frame of every size, mostly in GIF encoding
  (about 5M pixels a second in a production jail, on Graviton2 and Alpine's
  libvips). So its thumbnails may encode at most 50M pixels, every frame of
  every size counted, about 10s; past that they are of the first frame
  (`meta.firstFrame`). So are those of an animation whose frames would take
  more than 40M pixels to decode together (width x height x frames, about
  160 MB of raw RGBA), read from its header before any frame is. A GIF size that comes out the GIF's own size (up to
  8 MiB) is its bytes as they are, and the other sizes are made largest first,
  each from the smallest already made that covers it. The jail has 20s, as long
  as the build waits (`build/thumbnail/create.js`).
- `resize` shrinks an image to fit inside a square, in its own format. With
  `{ thumbnail: <the thumbnail job's args> }` it also makes the thumbnails of the
  image it has just encoded, from those bytes (`meta.thumbnail`, outputs after the
  first), unless the result is over 16M pixels or 24 MiB. The image plugin asks
  this of a post's first image (`build/thumbnail/seed.js` stores the result where
  `build/thumbnail` looks), so that image needs one jail, not two; a resize that
  can't make them still succeeds and `build/thumbnail` runs its own job.
- `to-png` converts an image (HEIC, AVIF, TIFF...) to PNG. With `{ exif: [fields] }`
  it also reads the image's EXIF from the same bytes (`meta.exif`, as the `exif`
  job returns it, or null; a failing exiftool never fails the conversion), so a
  conversion that runs needs one jail and one read of the file, not two. A small
  image is decoded with exiftool running beside it; one over 25M pixels is read for
  its EXIF first, so their memory is never held together in the jail's 512 MiB.
- `exif` exiftool on stdin, reduced to the fields asked for. It spawns
  `/usr/bin/perl /usr/bin/exiftool` directly; in-process it honours `EXIFTOOL_PATH`.
- `template-image` a template image setting: a decode check, then the original
  and its thumbnails, cropped and cut to a shape (`image-mask.js`, `crop.js`).
- `favicon` a template's favicon set, one ICO and a few PNGs.
- `pandoc` a docx, odt, rtf, org or markdown document to HTML, through
  `build/converters/pandoc.js`. The job picks pandoc's options from a few checked
  args (the format, and for markdown KaTeX, callouts and citations), never flags
  from the caller. A markdown post's bibliography and CSL come after the
  document in the input, their lengths in the args. outputs[0] is the HTML.
  A docx or odt is read with a marker in place of each of its files other than
  its XML, so its images never pass through pandoc: `meta.media` names the
  media pandoc extracted and `meta.entries` the archive's file for each, and
  `build/converters/pandoc.js` reads those from the document with the `unzip`
  job, as many at a time as a reply holds, then writes them to the blog's
  assets. This is what lets a document of photos convert: holding them in the
  worker took about six times the document's size, so one of 60 MiB passed the
  jail's 512 MiB; now it is about three times, under the 100 MiB a sync takes.
  A medium that isn't a marker has a null entry and its bytes as the next
  output. An RTF holds its images in the document itself (`\pict`), so
  its media all come back this way, and the rtf converter writes them to the
  blog's assets as the docx converter does. A document
  pandoc can't convert is `meta.error`, so it fails the build like any bad file
  without being a sandbox failure. The callouts Lua filter is `jobs/callouts.lua`.

  **In a jail it is a worker** (see below): `pandoc lua jobs/pandoc-worker.lua`,
  which converts one document after another, so a document doesn't pay for a
  jail, Node and pandoc's start-up each time (a typical post went from about
  104 ms to 22 ms through the broker, before nsjail's own setup). The worker
  converts exactly as `jobs/pandoc.js`, the in-process job that development and
  the specs run, does with the CLI; `tests/pandoc-worker.js` runs every
  converter fixture through both, so a change to the options in one must be
  made in the other. It has the usual 512 MiB and 128 MiB `/tmp`, under the
  unit's sandbox subtree's cap, and caps pandoc's heap at 256M. A document gets
  15s, after which the broker kills its worker: the caller fails that document
  with "Pandoc exited ... (timed out)", and `alerts.js` logs it instead of
  emailing. pandoc killed by the jail's memory limit is `SANDBOX_KILLED`, which
  emails the admin; a heap pandoc can't grow (it exits) is `SANDBOX_FAILED`.
- `unzip` a zip archive into its files, one output each. It refuses absolute and
  upward paths, symlinks, too many records, too many bytes and too high a ratio
  (a bad archive is a `meta.error`, not a thrown error). It takes archives up to
  128 MiB, and output stops at 60 MiB.
  With `only`, a list of names, it reads just those, and a file that would take
  the batch past `maxBytes` ends the batch instead of failing it (unless it is
  the first), so a caller gets an archive's large files in turns.
- `zip-index` and `zip-entries` read a zip archive that may be far bigger than
  memory, such as a site export kept in the bucket (`app/export`), through
  `app/sandbox/zip.js`. `zip-index` is sent the archive's last 32 MiB, which
  must hold its central directory. It returns every entry's name, offset,
  sizes, method and CRC-32, with unzip's refusals and a few of its own (tail,
  encrypted, method): at most 200,000 entries and 1 TiB in all.
  `zip-entries` is a **stream job**: it is sent the archive's bytes from the
  first entry it is asked for, straight from the bucket, and inflates the
  entries it is asked for as the bytes arrive. It checks each local header
  against the central directory, and each entry's size and CRC-32 before it
  writes a `{ verified }` line, after which the caller may use the entry. The
  jail, the broker and the app each hold a chunk at a time, so an entry or a
  batch may be any size. Each batch gets 600s, at most 1,000 entries and at
  most 2 GiB of the archive.
- `fetch-image` fetches an image from a URL and re-encodes it, for the remote
  images in posts (`helper/transformer/download`), so Node never handles the
  bytes a server sent. It has a network: see below. Args are `{ url, etag,
  lastModified }`; the job checks the URL (http or https, no credentials) and
  the two conditional headers itself, and sends no others. It follows up to 5
  redirects, each checked the same way, and gives up after 20s, or 5s without
  data. The body is capped at 32 MiB as it arrives and again once its gzip,
  deflate or brotli is undone, so a small bomb stops there. It must be a JPEG,
  PNG or GIF of at most 24 million pixels, every frame counted, or 12 million
  for what is decoded whole: a progressive JPEG (unless its chroma is 4:2:0),
  an interlaced PNG and WebP. Measured, the worst of these stays under about
  220 MiB. It comes back in that format, shrunk to fit inside 3000 px as the
  callers do anyway (which lets the decoder shrink as it reads): JPEG and WebP
  at quality 90, with the EXIF rotation applied and only the colour profile
  kept, a GIF still animated and its size.
  Never SVG, which sharp can only rasterise: a remote SVG stays a remote link.
  `meta` is the status, the caching headers (`etag`, `lastModified`,
  `expires`, `cacheControl`, `age`), the format and size; a 304 has no
  output. Whatever the URL does is `meta.error` (with `meta.code` for a network
  error), so the job only fails when the jail is broken, and that is alerted.

- `fetch` a batch of up to 32 URLs, fetched one after the other in one jail, for
  everything else the app fetches from a URL it doesn't trust: an import's
  images, audio and PDFs (`dashboard/site/import/helper/download.js`), domain
  verification, the featured-site checks and the SSL warm-up of a new blog or
  domain. Callers use the client, `sandbox/fetch` (`one(request)`, which throws,
  and `many(requests)`, which answers each URL by itself), not `sandbox.run`. It
  shares `jobs/fetching.js` with `fetch-image`, so it has the same limits: 5
  redirects, a byte limit on the wire and again after gzip, deflate or brotli is
  undone, 5s without data in a body, and a time for the whole request with its
  redirects (`timeoutMs`, 20s by default and 30s at most), which is also how
  long it waits for any response's headers (10s for `fetch-image`): the first
  visit to a domain can wait on its certificate.
  Args are `{ requests: [...] }`, and each request is `url`, `kind` and options:
  - `kind: "text"` (the default) a body of at most `maxBytes` (1 MiB by default,
    8 MiB at most), decompressed in the jail and returned as the string `text`.
    `truncate` keeps the first `maxBytes` instead of failing on a longer one.
  - `kind: "file"` the bytes, at most 50 MiB, after a check of what they are:
    `check: "pdf"` wants `%PDF-` at the start, and `check: "audio"`, like no
    check, refuses a body that starts like HTML, SVG, XML or JSON or has an
    `<html>`, `<svg>` or `<script>` near the start. The importer writes these
    into a blog's folder, so what the remote server calls a PDF can't be a page
    that is served as one.
  - `kind: "image"` a JPEG, PNG, GIF or WebP, decoded and encoded again exactly as
    `fetch-image` does (`jobs/reencode.js`): its `format`, `width` and `height`
    come back, and anything else, SVG included, is an error. The importer's
    images use this, so what it writes into a folder is libvips's output, not
    the server's.
  - `kind: "html"` a web page that the jail parses itself, so Node never does:
    the request names one fixed `extract`ion (`jobs/html.js`), and what comes back
    is its small, validated structure as `extracted`, not the page. The only one
    is `"og-video"`, the player a page names in its Open Graph tags
    (`{ src, width, height }`, each only if present and valid: `src` an http(s)
    URL with no space, quote or angle bracket, the sizes whole numbers of
    pixels up to 10,000), for bandcamp embeds
    (`build/plugins/videoEmbeds/bandcamp.js`); and `"link-card"`, what a link
    card shows for a page (`build/plugins/linkCards`): its title, description,
    site name and `<title>` as capped text, and its preview image and largest
    icon as http(s) URLs without credentials, resolved against the page's URL
    after redirects. `maxBytes` is 2 MiB (the most the
    parser takes) and `truncate` reads the head of a longer page. A page the
    parser refuses (see `parse-html`) is an error of that request. The
    caller never supplies a selector or code.
  - `ip` connects the first request to that address, with the URL's host as the
    Host header and the TLS name, as domain verification needs (the address it
    resolved itself, which the resolver in the jail may not agree with yet). A
    redirect goes where the server says. The egress filter still applies: a
    private address is refused as for any other.
  - `method` (`GET`, `HEAD`), `redirect` (`follow`, `manual`), `anyStatus` (a body
    for any status, not only 2xx: the status is in the answer) and `headers`
    (`userAgent`, `referer`, `accept`: no others are sent).

  `meta.results` has one entry for each request, in order, and `outputs` one
  buffer for each. A request that can't be fetched is `{ error }` (with `status`,
  `code` for a network error or `timedOut`), so the job fails only when the jail
  is broken. A batch keeps one body of any size up to the limits and others only
  while all of them together stay under 16 MiB, so the jail's memory is the
  first body's plus 16 MiB (and an image's decode: see below); a request left
  over is `{ error, deferred: true }`, not tried or not kept, and the client
  sends it again in a later jail. A batch has 60s in all and its jail 75s.
  `many` splits a longer list across jails of 32, and everything it returns is
  in memory at once. In production a unit with no sandbox refuses, as the old
  egress boundary did.

  The importer collects a post's images, then its audio, then its PDFs, and
  fetches each kind a jail's worth at a time (`download.prefetch`): a batch is
  fetched when the import reaches its first URL, and the next only when it
  reaches a URL that isn't in it, so Node holds one batch's bodies, not the
  post's, and the import's 1 GiB limit, checked as each is taken, stops the
  next batch from being fetched. A bulk import pays for a jail's start once for
  several files, not for each. A request is started only with the whole of its
  `timeoutMs` left in the batch's 60s, else it is put off like one that didn't
  fit, not cut short; and `many` takes a `signal` and starts no jail after it
  aborts.

- `parse-html` parses the HTML of a post the importer holds, so Node doesn't:
  a post comes from an Are.na block (remote text) or from an export, and the
  importer's stages used to hand it to cheerio and Turndown. The input is the
  HTML; `args.op` names one of three fixed operations and a caller supplies no
  selector or option (`jobs/html.js`, `jobs/parse-html.js`):
  - `scan` (`kind` `images`, `pdfs` or `audio`) `meta.urls`, the http(s) URLs of
    that kind in the post, each once, in order, at most 1000 of at most 2048
    characters: every `<img src>`; every `<a href>` whose whole address ends in
    `.pdf`; every `<audio src>`. `outputs[0]` is the post as the parser writes it
    back, which is what the importer keeps if nothing is downloaded.
  - `rewrite` (`kind`, `replacements`: a list of `[url, name]`) `outputs[0]` is the
    post with each URL changed to its name: an image's `src` and the link around
    it if that went to the same address; a PDF link's `href` and its text if
    that was the address; audio's `src`. A name is set as an attribute value,
    never parsed.
  - `markdown` `outputs[0]` is the post as Markdown (Turndown, GFM, with
    nothing escaped and audio, video and iframes kept).

  The importer does a `scan` for each of its PDF, image and audio stages, one
  `rewrite` for a stage that downloaded something, and one `markdown`
  (`dashboard/site/import/helper/html_assets.js`). Markup it won't parse is
  `meta.error` (the stage fails that post with the message, and downloads
  nothing), not a failure of the job: more than 2 MiB, more than 30,000 tags
  (each `<` that starts a tag or a closing tag), a tag with more than 256
  attributes (parse5 takes 16s over 100,000), or nested more than 500 deep (the
  parser and the serialiser recurse, and parse5 is slow in depth). The depth
  limit is enforced while the tree is built (a tree adapter that checks each
  node's depth), and the others by one pass over the text before parsing, so a
  hostile page is refused in milliseconds. It has no network, a 384 MiB cgroup
  and a heap limit of 256 MiB. Measured in a real jail, the worst accepted posts
  (2 MiB of text, a comment or one attribute; 29,000 `<li>`; 14,500 links)
  peak at about 160, 220, 275 and 300 MiB for the whole jail with Node and the
  modules, and finish in under 5s; a post of ordinary size takes about 30 MiB
  and 100ms.

Callers write any output files themselves: the jail can't reach the data mount.
Args are JSON and every job checks them, since they come from the less trusted side.

## Protocol

One connection is one job, on `/run/blot-sandbox/broker.sock` (0660, root and group 1000, in a root-owned directory: root must never chown a path the app could replace).

1. The client sends one JSON line, `{"job":"metadata"}`. Every byte after it is
   piped unparsed to the jail's stdin, up to the job's `maxInputBytes`; the
   client ends its side of the socket to end the input. The client sends its
   arguments as a line of JSON and then the input, which `jobs/main.js` reads.
2. When the jail exits, the broker answers with `{"ok":true,"length":N}` and
   then N bytes: the jail's stdout, unparsed. Or `{"ok":false,"error":"<code>"}`
   with `busy`, `unknown-job`, `input-too-large`, `output-too-large`, `failed`,
   `killed` or `timeout`.
3. The jail's stdout is `{"meta":...,"lengths":[...]}` and then the output
   bytes. The client checks it against N and the lengths; the broker never
   reads it.

A job marked `stream: true` in `jail.js` (only `zip-entries`) is answered
differently, so that neither the broker nor the client holds its output.
The broker answers `{"ok":true,"stream":true}` as soon as the jail starts.
It then sends the jail's stdout as it comes, in frames of `<length>\n<bytes>`.
If the client falls behind, it pauses the jail's stdout, so the jail waits.
The end is a frame of length 0 and then the result line, `{"ok":true}` or
`{"ok":false,"error":"<code>"}`. A stream job reads its input as a stream
(`jobs/main.js`) and writes its output in its own format. In the app,
`sandbox.stream(job, args, input)` takes a Buffer or a Readable and resolves
to a Readable of the output. That Readable errors with the `SANDBOX_` code if
the job fails, even partway, so a caller only trusts what the job itself
marks as checked.

The broker runs at most 4 jails, fewer of a job with its own `maxRunning` or `cgroups`, and queues 32 more, then answers `busy`. `thumbnail`, `resize` and
`to-png` share one `maxRunning` of 2 (their `group` in `jail.js`), so two of
them decode at once per unit, however they mix; the rest wait in the queue, which
drops a request after 60s. It
takes no paths, and logs one line per failed job with no input data. A client
that vanishes after ending its input is not noticed until the jail finishes,
which is at most its time limit.

## Workers

A job with `worker` in `proxy/unit/sandbox/jail.js` (only `pandoc` so far)
keeps its jails for many requests instead of starting one for each. The
client's side is the same: one connection is one request, answered as a jail's
stdout. The broker takes an idle worker, or starts one, and sends it the
client's bytes in frames, `<length>\n<bytes>`, ended by `0\n`. The worker
answers `<length>\n` and that many bytes, or `E\n` for arguments it refuses
(`failed`, and it carries on). A busy worker counts as a running jail, as any
job does, so the broker's limit of 4 and its queue are unchanged.

- **Replaced** when it dies (`failed`, or `killed` past the jail's memory),
  answers nonsense, takes longer than `requestSeconds` on a request
  (`timeout`), gets more input than the job's limit, or loses its client
  mid-request.
- **Retired**, by closing its stdin, after `requests` requests or
  `maxAgeSeconds` (before nsjail's own time limit, its whole life,
  `timeSeconds`), after `idleSeconds` idle, after a heavy request (more than
  `heavyInputBytes` in or `heavyMs` of work, since its heap may have grown), or
  when `maxIdle` workers already wait.

So a worker sees documents from many blogs, one after another. A document
that compromised pandoc could tamper with the HTML of those converted after
it in the same worker, for as long as it lives. That is accepted for the
speed, as screenshot batches accept it for their pages; the jail boundary
itself is unchanged.

Memory: at most 4 busy workers (the broker's limit across all jobs) and
`maxIdle` (1) idle one, all in the unit's sandbox subtree. An idle pandoc
worker holds about 20-40 MiB of its own; the ~85 MiB of pandoc's binary is page
cache that every pandoc jail shares.

## Adding a job

1. Add `jobs/<name>.js` exporting `run(args, input)`, returning
   `{ meta, outputs: [Buffer, ...] }`. `meta` must be JSON.
2. Add `<name>` to `JOBS` in `jobs/main.js` and an entry in `proxy/unit/sandbox/jail.js`
   (command, memory, time and byte limits). The names are `/^[a-z-]+$/`.
3. If it needs a binary or library the jail doesn't bind, add a read-only bind
   in `jail.js`. Never bind `/usr` or `/`.

## Jobs with a network

`screenshot` runs Chromium on a URL, and `helper/screenshot` uses it whenever the unit has a sandbox: since the airlock
container went (#2257) production has no other browser. Every URL is treated as hostile, whoever asks:
customer sites run their own template code. The job starts its own Chromium, driven
over a pipe so there is no DevTools port, and all of it goes when the job ends.

**A job is a batch of up to 8 pages**, taken one after the other in one Chromium, each in a fresh incognito context.
A job costs about 2.1 s before it touches a page (jail, Chromium, re-encode; measured on production, 3 Nov 2026), and
a batch pays it once. Pages from different sites and customers share a batch on purpose. This accepts that a hostile
page that compromises Chromium (`--no-sandbox` inside the jail) can tamper with or break the other screenshots of its
batch, and that one heavy page can kill its batch (`helper/screenshot` then retries each page alone). The host is
protected by the jail boundary itself: no secrets or env vars, no data mount, the egress filter, no capabilities,
seccomp. That is the same for one page or eight. The rule: keep the boundary intact above all; isolation between
jobs inside one jail is not a goal, so don't split batches by site or customer.

`fetch-image` and `fetch` fetch with Node's `http` and `https`: their own jail is behind the egress filter. (A
forward proxy in a jail of its own, tinyproxy, carried these fetches until they became jobs; it is retired.)

Their jails differ from the others (`networkArgs` in `proxy/unit/sandbox/jail.js`):

- **The network is pasta, inside the jail's namespace,** and it is only safe with
  the filter: alone it reaches the instance metadata service and the host's
  loopback. `enter-network.sh` loads `egress.nft`, drops every capability and
  sets no-new-privs before the job starts, and the job doesn't start if that fails.
  The unit needs `/dev/net/tun`, and `setns` and `unshare` in its seccomp profile.
- **It is started by uid 65001, not root,** because pasta won't start from a root
  nsjail. So nsjail can't make cgroups: the broker's shell joins the job to a
  free one of the job's `cgroups` first, whose limits are the job's, and the
  broker kills what is left in it afterwards. So each holds one jail at a time.
  The browser's is `/sandbox-browser-cgroup` (`/sys/fs/cgroup/system.slice/system-blot.slice/system-blot-<unit>.slice/browser`
  on the host), so one screenshot runs at a time per unit. `fetch-image`'s is
  `/sandbox-cgroup/fetch-image`, 256 MiB and 64 pids, and `fetch`'s is
  `/sandbox-cgroup/fetch`, 256 MiB and 64 pids; the broker makes both when it
  starts (`proxy/unit/sandbox/cgroup.js`). So one `fetch-image` and one `fetch`
  run at a time per unit, and a slow server holds the rest of its own job up for
  as long as 20s. That is background build work. A fetch-image waits in a queue of
  its own, at most 8, inside the broker's, so a backlog of them never fills
  the queue the dashboard's jobs wait in: past it, or after a minute queued,
  the answer is `busy` (logged, not emailed: see Alerts) and the post keeps its remote link.
- **`fetch` has a cgroup and a queue of its own.** An import's files, the
  domain checks and the featured-site checks run beside the post builds'
  images, not in turn with them, so an image never waits behind a batch (which
  took up to 1.5s in production while the sync held the blog's lock). Each
  job's queue is its own (`fetch` 16, `fetch-image` 8). A domain check can still
  wait for an import batch that is running (the verification's 5s covers the
  request, not the wait).
- **The fetch shares the unit's sandbox subtree** (`system-blot-<unit>.slice/sandbox`,
  512 MiB) with the image jobs (each up to 512 MiB, and one at a time for the three sharp jobs that decode a whole image). The fetch
  jobs' cgroups are in it, so their 256 + 256 MiB are limited by its 512 MiB, not added to it: the image jobs
  have whatever the fetch jobs aren't using. (The retired proxy jail's
  128 MiB cgroup is gone from it.) The subtree's final size is for
  the unit memory work (TODO) to set from measured peaks.
- **`/proc` is the container's, read-only, for the browser job only.** Chromium aborts without a real one.
  A job can read the unit's process list and command lines, so no secret may
  ever be on a command line. Other uids' `environ`, `maps` and `fd` are denied.
  `fetch-image` has none, and no fonts or `/etc/ssl/certs`: Node has its own CAs.
- **Never bind `/etc/ssl`.** The unit's TLS private keys are at `/etc/ssl/private`.
- **The seccomp policy** is `policy-browser.kafel`: the other jobs' policy with
  `socket` allowed for Unix, IPv4, IPv6 and the two netlink protocols nft uses.

- **The PNG is re-encoded in the jail.** Chromium's bytes come from a process that
  ran a hostile page, so the job decodes them with sharp and returns the PNG sharp
  writes: no ancillary chunks or metadata, and no bigger than the viewport in
  screen pixels (width and height times the device scale factor of 2). In a batch
  this happens right after each page, with its context closed and Chromium idle,
  so only one raw PNG is held at a time; for a 1260×778 @2x shot it takes about
  10 ms and adds about 10 MiB, nothing next to the browser's. Bytes that don't
  decode fail that page. Node still checks the PNG signature before writing them.
- **A batch has limits of its own.** Args are `{ pages: [{ url, width, height, mobile }] }`,
  1 to 8 pages (the single-page form still works). A page keeps its limits
  (HTML 10 s, render grace 8 s, screenshot 5 s, closing 3 s: 26 s at worst), and the
  browser cgroup runs one job at a time while the broker answers `busy` to a
  request queued for 60 s, so a batch must be short enough to wait behind. The
  job therefore starts no page after 40 s (typical pages take 3-7 s, so 8 fit
  in 30-40 s), and a page it didn't reach, or whose PNG would
  take the replies past 56 MiB, comes back `deferred` for the client to send
  again in a later batch (without counting as a failed attempt). The jail's limit
  is 70 s, the backstop (40 s plus a page started at the last moment, 26 s, plus
  closing), and the client's 150 s covers a minute queued and then a job. A
  `busy` answer to a batch is backpressure: `helper/screenshot` sends its pages
  again after 5 s, up to 6 times, before failing them, and it is logged, not
  emailed (`alerts.js`). A `deferred` page is a result, not an error, so
  `alerts.js` never sees it. If Chromium dies mid-batch the pages done are returned and the rest are
  deferred. If the job as a whole is killed (the 1 GiB browser cgroup's OOM kill
  takes the group) or times out, `helper/screenshot` sends each page of that
  batch on its own, so a heavy page costs only itself.
- **A memory watchdog gives up on a heavy page before the cgroup's OOM kill
  takes the batch** (`jobs/screenshot-memory.js`). While a page loads and
  renders, the job reads its total memory every 250 ms and, once it reaches 85%
  of the browser cgroup's `memory.max`, closes that page's context and answers
  `{ retryable: false, tooHeavy: true, host, peakBytes, meter }` for it, then
  goes on with the next page. The limit comes from the broker, which reads
  `memory.max` when it spawns the job and passes it in
  `BLOT_BROWSER_MEMORY_MAX` (`jail.js`; no bind is added: the jail can't see
  the cgroup); `max` (unlimited or unreadable) means 430 MiB, and without the variable (development, specs) the job judges no page. The reading is the
  memory the cgroup can't reclaim, anonymous and shared, summed over the
  processes in the jail's cgroup: `Pss_Anon` and `Pss_Shmem` from
  `smaps_rollup` (which split shared pages between the processes that map them,
  so the sum is what the cgroup is charged), or `RssAnon` and `RssShmem` from
  `status` for a process whose `smaps_rollup` can't be read (Chromium's
  processes are non-dumpable, so in production that is all of them; within 8%
  of the cgroup). File pages are left out: the kernel drops them before it
  kills, and RSS counts Chromium's binary once per process, which made the old
  RSS reading about twice the cgroup's and gave up on pages that fit. The jail's `/proc` is the container's (`--disable_proc` and a bind), in
  a pid namespace of its own, so the job's `process.pid` is not a pid in it; but
  nsjail also gives the jail a cgroup namespace, whose root is the browser
  cgroup (the job joins it first), so the job's processes are exactly those whose
  `/proc/<pid>/cgroup` reads `0::/` and every other process reads `0::/../...`.
  Where none is found the meter reads nothing and the page is not judged (as
  before the watchdog). The client treats the answer as a final failure (no single-page
  retry, which would fail again), so a link preview falls back as it does for any
  failed screenshot, and logs one `Page too heavy for the browser` line with the
  host (never the query), the peak and which meter read it (the job's own stderr
  is not logged). Every screenshot that is taken is unchanged: pages that need
  more than the budget get none.
- **Videos never play** (`STILL_VIDEOS` in `jobs/screenshot.js`). A script
  run before the page's own makes `play()` resolve without playing and takes
  `autoplay` off every video, so each shows its poster, or else its first
  frame; muted videos autoplay under any autoplay policy, and a playing
  decoder's frames can pass the cgroup's limit faster than the watchdog reads.
  A video or audio request goes ahead only when a video with no poster in the
  page that asked wants that URL: a loaded video holds a decoder (about 70 MiB
  at 1440p) whether it plays or not, and one with a poster shows the poster
  anyway. A page of eleven 1440p videos with posters went from the cgroup's
  OOM kill to 330 MiB.
- **The Chromium flags change no pixels** (`jobs/screenshot-args.js`). The
  one `--disable-features` flag (Chromium honours only the last) also turns off
  `BackForwardCache`, `MediaRouter`, `OptimizationHints` and `Translate`, and
  `--renderer-process-limit=1` shares one renderer, which site isolation being off
  already allows. Device scale factor, viewport, fonts, images and media
  loading are untouched.
- **`helper/screenshot` coalesces requests** from every caller (bookmark links,
  the template gallery): a request waits at most 150 ms for company, a batch
  goes at 8, only one batch is out at a time per process, and what arrives
  while it runs goes out as soon as it is done. A lone request is delayed
  150 ms. The retry (3 attempts, 1 s apart) is per page and re-batched.
- **What a batch costs.** Starting the jail, Chromium and the re-encode takes
  about 2.1 s per job on production (`about:blank`, measured 3 Nov 2026), and
  a real page 2.7-7 s per job. A batch pays the 2.1 s once, so each page after
  the first in a batch saves about that much.

A page that can't be screenshotted comes back as its entry in `meta.results` (`error`
and `retryable`); only a broken job is a job failure.

## Node's filter

With the sandbox on, the unit's seccomp profile gives the whole container `clone`
with namespace flags, `mount`, `umount2`, `pivot_root`, `sethostname`, `setns` and
`unshare`, so nsjail and pasta can build jails. Node needs none of them, and
creating a user namespace is the usual first step of a kernel exploit. So the
supervisor starts Node under a second filter (`proxy/unit/sandbox/node-filter.js`,
written when the image is built) that refuses them, and refuses 32-bit calls and
`clone3`, whose flags seccomp can't read. Everything Node spawns inherits it, and
no-new-privs comes with it, so no setuid program works under Node. The broker
starts separately, as it must. OpenResty isn't filtered, and
neither is anything run by `docker exec`.

## Markup from the network

The sandbox parses markup that came from the network, so the parsers' bugs and
the cost of hostile markup stay in a jail. Where Node does still parse such
bytes, and why:

- **In the jail:** bandcamp's page (`fetch`, `kind: "html"`), and the HTML of an
  imported post: the PDF, image and audio stages and the Markdown conversion
  (`parse-html`). This includes the importers' Are.na blocks, and a WordPress or
  Blogger export's posts, which go through the same stages.
- **Not markup:** domain verification, the featured-site checks and the SSL
  warm-ups read a status, a header, a string comparison or (the subscription
  duration, at most 4 KiB) `JSON.parse`; Are.na's channel listing is JSON.
- **Out of scope, parsed in Node:** the importers' own parsing of an export the
  customer uploaded (WordPress WXR and Blogger's feed, `sources/*/parse.js`,
  `resolve_url`, `replace_embeds`, `remove_inline_images`); a blog's own files and
  entries at build time; the Google Drive document export; the documentation
  site's build, which fetches the maintainers' tool pages. The oEmbed embeds
  (Twitter, Flickr, Bluesky, Vimeo, YouTube) fetch JSON from a fixed host with
  `node-fetch` and put the `html` it names into the entry, which cheerio then
  parses along with the entry; moving that would not stop the parse, since the
  entry is parsed in Node anyway.

## Alerts

`alerts.js` emails the admin (`SANDBOX_ALERT`) when a job is killed, times out,
is cut short or answers nonsense, when the broker can't be reached or its queue
is full. A job that fails on bad input isn't reported, except
`fetch-image` and `fetch`, which answer bad input with `meta.error`, so their
failing means the jail is broken. A busy `fetch-image` or `fetch` is the other
way round: their short queues fill by design when builds have many remote
images and when an import is big, so that is logged with a count (`sandbox: job
fetch-image busy`, `sandbox: job fetch busy`) rather than emailed. A fetch that
is killed, times out (the job, not a URL), can't reach the broker or answers
nonsense is emailed like any job's. A `pandoc` or `thumbnail` job that times
out is the input's doing (a slow document, a slow image), so it is logged
(`sandbox: job thumbnail timed out`), not emailed; killed at its memory limit,
it is emailed. nsjail counts its time limit in whole seconds and exits 137 at
it, as at the memory limit, so the broker calls a jail killed within a second
of its `timeSeconds` a timeout. At most one
email per process every ten minutes, with counts for what happened in between.
The same failure for the same blog again within a day is logged (`sandbox: job
pandoc: killed again for this blog, not emailed`) rather than counted, so a
person re-saving a document too big for its jail doesn't send an email each
time: the file's build flag tells them.

## Why

- **The broker is root-owned.** A jail with its own uid and cgroups has to be
  started by root, so a root process is needed. The app (uid 1000) can rewrite
  everything under `/usr/src/app`, so root must never load code from there: the
  Dockerfile copies the broker to `/usr/local/lib/blot-sandbox`, root-owned and
  not writable by 1000, it requires only Node built-ins and its siblings, and
  the supervisor starts it with a clean environment (no secrets, no `NODE_OPTIONS`).
- **No `/proc`, except for the browser job.** `--disable_proc`. A fresh `/proc` can't be mounted under
  Docker's masked paths, and the alternative (`systempaths=unconfined`) would
  let root in the unit write host sysctls. sharp, exiftool and pandoc don't need it.
- **`-u 65000:65000:1`, not `--user`.** As root, `--user` leaves the job mapped
  to root outside the namespace.
- **Binds are listed, never `/usr`.** nsjail binds are recursive and
  `/usr/src/app/data` is the blog data mount. The jail has no `/bin`, so jobs
  run `/usr/local/bin/node file.js` and `/usr/bin/perl /usr/bin/exiftool`
  directly; `#!/usr/bin/env` scripts won't start. pandoc is a static binary,
  bound on its own: never `/usr/local/bin`.
- **The environment is empty** except `NODE_PATH=/usr/src/app/node_modules`,
  so `require("sharp")` resolves.
- **Job cgroups are inside the unit's slice.** The host makes
  `sandbox/` and `browser/` in `system-blot-<unit>.slice`
  (`config/host/scripts/unit-cgroups`), beside the unit's container, and the
  deploy binds them at `/sandbox-cgroup` and `/sandbox-browser-cgroup` with
  `--cgroupns=host`; `--cgroupns=private` can't move a job into them. Their own
  limits stop one job, and the slice's limit bounds the unit and its jobs
  together (#2795).
- **Jobs go first when the host runs out of memory.** The broker's shell sets
  `oom_score_adj` to 1000 before it execs nsjail, so a job is killed before the
  units' Node: `node-b` sets itself to 900 (`app/index.js`) and `node-a` stays
  at 0 (OpenResty is at -900 and a `docker exec` script at 1000: "Kill order" in `proxy/unit/supervisor.sh`). Only Redis's BGSAVE child, also 1000 and larger, goes ahead of it. Set as root, the job's uid can't lower it. The proxy jail is left alone.
- **The seccomp profile** (`proxy/deploy/sandbox-seccomp.json`) is Docker's
  default plus `clone`, `mount`, `umount2`, `pivot_root` and `sethostname`, so
  nsjail can build the jail, and `setns` and `unshare` for pasta. Nothing else is added: not `--privileged`, not
  `seccomp=unconfined`, no capabilities. The jail's own policy
  (`proxy/unit/sandbox/policy.kafel`) is much tighter and blocks those calls.
