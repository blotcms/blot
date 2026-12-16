const tinycolor = require("tinycolor2");
const FONTS = require("../static/fonts");
const { stackWithFallback } = require("../static/fonts/fallback");
const {
  fontStylesFor,
  syntaxHighlighterLocal,
} = require("../../models/template/injectLocals");
const SYNTAX_HIGHLIGHTER_IDS = new Set(
  require("../static/syntax-highlighter").map((theme) => theme.id)
);
const DEMO_BLOGS = new Set(Object.keys(require("../../templates/demo/config")));

// The template pages on the brochure (/templates, js/template-customise.js)
// let a visitor try a template's colours and fonts on its demo site, in an
// iframe of preview-of-<template>-on-<demo blog>.<host>/?text_color=...
// This changes, for that one request, the template locals the page renders
// with. Nothing is stored on the server. The choices also go in a session
// cookie on the preview host, so the stylesheet the page links to, and the
// pages reached by clicking around the demo, render with them too.
//
// Templates print colours and font stacks and styles straight into their
// CSS, so only keys the template already has are taken, a colour only as
// the hex Blot writes itself, and a font only as the id of one of Blot's
// own fonts, whose stack and styles come from the font list. The code
// colours (syntax_highlighter, Documentation's) are taken as the id of one
// of Blot's themes, which the template pages' palettes pair with their
// colours (documentation/build/template-palettes.js). Anything else is
// ignored.

const COOKIE = "demo-overrides";
const RESET = "reset";
const MAX_COLOR_LENGTH = 64;

const FONTS_BY_ID = new Map(FONTS.map((font) => [font.id, font]));

const isColorKey = (key) => key.includes("_color");

// As the template editor (dashboard/site/template/load/font-inputs.js)
const isFontKey = (key) =>
  (key === "font" || key.includes("_font")) &&
  key !== "syntax_highlighter_font";

const isSyntaxHighlighterKey = (key) => key === "syntax_highlighter";

const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

// A key a visitor may change: one the template has, a colour, a font or
// the code colours
function isOverridable(locals, key) {
  return (
    has(locals, key) &&
    (isColorKey(key) || isFontKey(key) || isSyntaxHighlighterKey(key))
  );
}

// The value Blot would store for it, or null
function canonical(key, value) {
  if (typeof value !== "string") return null;

  if (isColorKey(key)) {
    if (!value || value.length > MAX_COLOR_LENGTH) return null;
    const color = tinycolor(value.trim());
    if (!color.isValid()) return null;
    return (
      color.getAlpha() < 1 ? color.toHex8String() : color.toHexString()
    ).toLowerCase();
  }

  if (isFontKey(key)) return FONTS_BY_ID.has(value) ? value : null;

  if (isSyntaxHighlighterKey(key))
    return SYNTAX_HIGHLIGHTER_IDS.has(value) ? value : null;

  return null;
}

// The accepted choices among [key, value] pairs, in canonical form
function accept(locals, pairs) {
  const accepted = {};
  for (const [key, value] of pairs) {
    if (!isOverridable(locals, key)) continue;
    const valid = canonical(key, value);
    if (valid !== null) accepted[key] = valid;
  }
  return accepted;
}

// The font local for a font id, as models/template/injectLocals stores it
// and lib/models (withFontFallbacks) reads it: the stored size and line
// height are kept, everything else comes from Blot's font list
function fontLocal(key, stored, id) {
  const font = FONTS_BY_ID.get(id);
  const base = stored && typeof stored === "object" ? stored : {};
  return {
    ...base,
    id: font.id,
    name: font.name,
    stack: stackWithFallback(font),
    styles: fontStylesFor(key, font),
  };
}

function apply(locals, accepted) {
  const result = { ...locals };
  for (const key of Object.keys(accepted)) {
    if (isColorKey(key)) result[key] = accepted[key];
    else if (isSyntaxHighlighterKey(key))
      result[key] =
        syntaxHighlighterLocal(key, locals[key], accepted[key]) || locals[key];
    else result[key] = fontLocal(key, locals[key], accepted[key]);
  }
  return result;
}

// The choices in the request's cookie, which app/blog otherwise ignores
function readCookie(req) {
  const header = req.headers && req.headers.cookie;
  if (typeof header !== "string") return [];

  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1 || part.slice(0, index).trim() !== COOKIE) continue;
    try {
      return Array.from(
        new URLSearchParams(decodeURIComponent(part.slice(index + 1).trim()))
      );
    } catch (e) {
      return [];
    }
  }

  return [];
}

const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: true,
  sameSite: "lax",
  path: "/",
};

function eligible(req) {
  return (
    req.preview === true &&
    !!req.blog &&
    typeof req.blog.template === "string" &&
    req.blog.template.indexOf("SITE:") === 0 &&
    DEMO_BLOGS.has(req.blog.handle)
  );
}

// Returns the locals to render with: the template's own, or a copy with
// the visitor's choices. Sets req.previewOverrides when there are some.
module.exports = function demoOverrides(req, res, locals) {
  if (!locals || !eligible(req)) return locals;

  const query = req.query || {};

  if (has(query, RESET)) {
    res.clearCookie(COOKIE, COOKIE_OPTIONS);
    return locals;
  }

  const fromQuery = Object.keys(query).filter((key) =>
    isOverridable(locals, key)
  );

  let accepted;

  // The query, when it has any of the template's colours or fonts, is the
  // whole set of choices and replaces the cookie's
  if (fromQuery.length) {
    accepted = accept(
      locals,
      fromQuery.map((key) => [key, query[key]])
    );
    if (Object.keys(accepted).length) {
      res.cookie(
        COOKIE,
        new URLSearchParams(accepted).toString(),
        COOKIE_OPTIONS
      );
    } else {
      res.clearCookie(COOKIE, COOKIE_OPTIONS);
    }
  } else {
    accepted = accept(locals, readCookie(req));
  }

  if (!Object.keys(accepted).length) return locals;

  req.previewOverrides = true;
  return apply(locals, accepted);
};

module.exports.COOKIE = COOKIE;
module.exports.canonical = canonical;
