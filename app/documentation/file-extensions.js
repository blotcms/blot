// The file extensions each file type's page lists (partials/
// file-extensions.html), in the type's tint with its text a darker shade
// (4.5:1 on the tint), as its card on /how/files (css/card-grid.css). In
// the right-hand column above On this page on wide windows, at the top of
// the page on narrower ones.
const TYPES = {
  markdown: {
    tint: "#E2E1F6",
    text: "#5553CE",
    extensions: [".txt", ".md", ".rtf", ".textbundle"],
  },
  "google-docs": { tint: "#DCE7F8", text: "#2A64B9", extensions: [".gdoc"] },
  "word-documents": {
    tint: "#EBDFF9",
    text: "#7A44CC",
    extensions: [".docx", ".odt"],
  },
  html: { tint: "#FCDFD4", text: "#B53B0B", extensions: [".html"] },
  images: {
    tint: "#DEF2E5",
    text: "#29774C",
    extensions: [
      ".png",
      ".jpeg",
      ".gif",
      ".tiff",
      ".webp",
      ".avif",
      ".heic",
      ".heif",
    ],
  },
  bookmarks: {
    tint: "#FAEFDC",
    text: "#896525",
    extensions: [".webloc", ".url"],
  },
  org: { tint: "#FBE2ED", text: "#A74473", extensions: [".org"] },
};

const PATHS = Object.keys(TYPES).map((slug) => `/how/files/${slug}`);

// Sets the page's extensions and, since each page is a guide, On this page
function fileExtensions(req, res, next) {
  const slug = req.path.split("/").filter(Boolean).pop();
  res.locals.fileExtensions = TYPES[slug];
  res.locals["show-on-this-page"] = true;
  next();
}

module.exports = { PATHS, TYPES, fileExtensions };
