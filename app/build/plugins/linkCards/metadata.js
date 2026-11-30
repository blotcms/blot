// What a card shows for a link, from what the sandbox extracted from its page
// (sandbox/jobs/html.js, extraction "link-card"), or from the link alone.

// docs.google.com / drive.google.com don't emit Open Graph tags, and a doc
// that isn't world-readable answers with a redirect to a sign-in page whose
// title is localised and unpredictable. Scraping either produces a nonsense
// card ("Sign in", "Page not found", ...), so these links are recognised by
// URL and get a clean branded card instead.
const GOOGLE_DOC_HOSTS = new Set(["docs.google.com", "drive.google.com"]);
const GOOGLE_TITLE_SUFFIX =
  /\s[-–]\sGoogle (?:Docs|Sheets|Slides|Forms|Drive)\s*$/i;

function googleProduct(url) {
  const path = url.pathname;
  if (path.startsWith("/spreadsheets/")) return "Google Sheets";
  if (path.startsWith("/presentation/")) return "Google Slides";
  if (path.startsWith("/forms/")) return "Google Forms";
  if (path.startsWith("/document/")) return "Google Docs";
  return "Google Drive";
}

function parse(href) {
  try {
    return new URL(href);
  } catch (err) {
    return null;
  }
}

function isGoogleDoc(href) {
  const url = parse(href);
  return Boolean(url && GOOGLE_DOC_HOSTS.has(url.hostname));
}

// documentTitle is the page's <title>, or "" when it couldn't be read
function googleDocsMetadata(href, documentTitle) {
  const url = parse(href);
  const product = googleProduct(url);
  const rawTitle = (documentTitle || "").trim();

  // A "published to the web" doc (/d/e/<id>/pub) renders the real document,
  // so its <title> is the doc name. For an ordinary /edit link the page is
  // the editor shell: trust the title only while it still carries the
  // " - Google Docs" suffix, otherwise it's most likely a sign-in wall.
  const published =
    url.pathname.includes("/d/e/") || /\/pub\b/.test(url.pathname);

  let title = "";
  if (published) {
    title = rawTitle;
  } else if (GOOGLE_TITLE_SUFFIX.test(rawTitle)) {
    title = rawTitle.replace(GOOGLE_TITLE_SUFFIX, "").trim();
  }

  return { title: title || product, description: "", siteName: product };
}

// The card's text and the remote image and icon to store, from the
// extraction, or null if the page has nothing to show
function fromExtracted(href, extracted) {
  if (isGoogleDoc(href))
    return googleDocsMetadata(href, extracted.documentTitle);

  const metadata = {
    title: extracted.title || "",
    description: extracted.description || "",
    siteName: extracted.siteName || "",
    remoteImage: extracted.image || "",
    remoteIcon: extracted.icon || "",
  };

  if (!metadata.title && !metadata.description && !metadata.remoteImage)
    return null;

  return metadata;
}

// What a card shows for a link whose page couldn't be read: a Google Docs
// link still gets its branded card, any other link has none and stays a link,
// since a card with only the hostname says less than the URL did
function fallbackMetadata(href) {
  return isGoogleDoc(href) ? googleDocsMetadata(href, "") : null;
}

module.exports = {
  fromExtracted,
  fallbackMetadata,
  isGoogleDoc,
};
