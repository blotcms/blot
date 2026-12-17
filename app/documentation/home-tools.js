// The homepage's tools section (index.html): three rows of six apps, each
// with its kind under its name, the kinds mixed. Each links to its guide in
// views/how/tools; the icons are in views/how/tools/icons.
//
// The icons go out as one image, side by side (build/home-tools-sprite.js),
// so the section costs one request rather than eighteen: each item shows its
// own 28px slice of it (css/home.css, .home-tools).

// The sprite, under the generated views
const SPRITE_PATH = "/images/home-tools.webp";

// Each icon's square in the sprite, in px: more than three times the 28px it
// shows at, for screens with three device pixels to the CSS pixel
const CELL = 96;
const SHOWN = 28;

const TOOLS = [
  ["obsidian", "Obsidian", "Writing", "png"],
  ["ia-writer", "iA Writer", "Writing", "png"],
  ["word", "Microsoft Word", "Writing", "svg"],
  ["lightroom", "Lightroom", "Photos", "png"],
  ["google-docs", "Google Docs", "Writing", "png"],
  ["ulysses", "Ulysses", "Writing", "png"],
  ["bear", "Bear", "Writing", "png"],
  ["soundcloud", "SoundCloud", "Audio", "png"],
  ["typora", "Typora", "Writing", "png"],
  ["mailchimp", "Mailchimp", "Newsletter", "png"],
  ["shortcuts", "Shortcuts", "Automation", "png"],
  ["disqus", "Disqus", "Comments", "png"],
  ["bandcamp", "Bandcamp", "Audio", "png"],
  ["plausible", "Plausible", "Analytics", "png"],
  ["buttondown", "Buttondown", "Newsletter", "png"],
  ["zapier", "Zapier", "Automation", "png"],
  ["fathom", "Fathom", "Analytics", "png"],
  ["ifttt", "IFTTT", "Automation", "svg"],
].map(([slug, name, kind, extension], i) => ({
  href: "/how/tools/" + slug,
  name,
  kind,
  // The icon's file in views/how/tools/icons, for the sprite
  icon: "/how/tools/icons/" + slug + "." + extension,
  // Where the item's slice starts in the sprite as shown (index.html)
  offset: -i * SHOWN,
}));

module.exports = {
  TOOLS,
  SPRITE_PATH,
  CELL,
  SHOWN,
  // The sprite's width as shown, for its <img>
  spriteWidth: TOOLS.length * SHOWN,
};
