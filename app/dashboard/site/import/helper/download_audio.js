const basename = require("path").basename;
const parse = require("url").parse;
const fs = require("fs-extra");
const htmlAssets = require("./html_assets");
const assetDirectory = require("./asset_directory");
const download = require("./download");
const lifecycle = require("../lifecycle");

async function download_audio(post) {
  // The post's audio (each http(s) <audio src> once) is found by the sandbox's
  // parse-html job, not by Node
  const scanned = await htmlAssets.scan("audio", post.html);

  // The post's audio in one jail, where there are several
  const prefetched = await download.prefetch(scanned.urls, {
    kind: "file",
    check: "audio",
  });

  return downloadAll(post, scanned, prefetched);
}

async function downloadAll(post, scanned, prefetched) {
  const replacements = [];

  for (const href of scanned.urls) {
    let name;

    try {
      name = nameFrom(href);
    } catch (e) {
      continue;
    }

    if (name.charAt(0) !== "_") name = "_" + name;

    let data;

    try {
      ({ data } = await download(href, {
        kind: "file",
        check: "audio",
        prefetched: prefetched,
      }));
    } catch (err) {
      console.log("Audio error:", href, err && err.message);
      if (lifecycle.current() && lifecycle.current().signal.aborted) throw err;
      continue;
    }

    try {
      const directory = await assetDirectory(post);
      await fs.outputFile(directory + "/" + name, data);
    } catch (e) {
      continue;
    }

    replacements.push([href, name]);
  }

  // With nothing downloaded, the HTML is what the parser wrote back
  if (!replacements.length) {
    post.html = scanned.html;
    return post;
  }

  post.html = await htmlAssets.rewrite("audio", post.html, replacements);
  return post;
}

function nameFrom(src) {
  return "_" + basename(parse(src).pathname);
}

module.exports = download_audio;
