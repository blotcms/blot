// clean-css minifies the dashboard's bundles; esbuild the docs bundle
const CleanCSS = require("clean-css");
const esbuild = require("esbuild");
const { join } = require("path");
const fs = require("fs-extra");
const recursiveReadDir = require("helper/recursiveReadDirSync");
const prettySize = require("helper/prettySize");
const clfdate = require("helper/clfdate");

const buildFinderCSS = require("../tools/finder/build.js");
// pane's stylesheet, built afresh each time (pane.assets() keeps the first)
const paneStyles = require("helper/pane/lib/css");
const {
  DOCUMENTATION_BUNDLE_EXCLUDES,
  FINDER_STYLESHEET,
  PANE_STYLESHEET,
} = require("./pageSpecificAssets");

const FINDER_FONTS = ["fonts.css"];

// Shared with the documentation bundle, in this order, ahead of the
// dashboard's own CSS
const DASHBOARD_SHARED_FILES = [
  "css/base.css",
  "css/authenticate.css",
  "css/buttons.css",
  "css/hljs.css",
  "css/icons.css",
  "css/inputs.css",
  "css/list-controls.css",
  "css/path.css",
  "css/steps.css",
  "css/trail.css",
  "css/truncate.css",
  "partials/breadcrumbs.css",
  "partials/footer.css",
  "partials/header.css",
];

// Only the template editor's pages use these
const isTemplateEditorFile = (filePath) =>
  /\/dashboard\/template\/(controls|css\/(codemirror-theme|editor|presets))/.test(
    filePath
  );

// The template editor's control that the brochure's template pages use too,
// for trying a template's fonts: template-customise.min.css
// (js/template-customise.js). Its colours are tried as palettes, styled in
// css/blot.css.
const CUSTOMISE_FILES = ["dashboard/template/controls/font.css"];

const isExcludedFromDocumentationBundle = (filePath) =>
  DOCUMENTATION_BUNDLE_EXCLUDES.some((suffix) => filePath.endsWith(suffix));

// The bundles a changed stylesheet (a path under the views, as the watcher
// gives it) goes into, so an edit rebuilds only those: a docs stylesheet
// takes a fraction of a second rather than the five or so all of them took.
// With no path, all of them.
function bundlesFor(path) {
  if (!path)
    return {
      documentation: true,
      windows: true,
      dashboard: true,
      editor: true,
      customise: true,
    };

  // pane's own stylesheets and icons (the watcher passes them as
  // helper/pane/...): the windows' stylesheets only
  if (path.startsWith("helper/pane/"))
    return {
      documentation: false,
      windows: true,
      dashboard: false,
      editor: false,
      customise: false,
    };

  const dashboard = path.includes("dashboard/");
  const shared = DASHBOARD_SHARED_FILES.includes(path);

  return {
    documentation: !dashboard && !isExcludedFromDocumentationBundle("/" + path),
    windows: false,
    dashboard: shared || (dashboard && !isTemplateEditorFile("/" + path)),
    editor: dashboard && isTemplateEditorFile("/" + path),
    customise: CUSTOMISE_FILES.includes(path),
  };
}

// The docs bundle is minified by esbuild, which takes a few hundred ms
// where clean-css took two to three seconds, for the same compressed size.
// The targets keep it from writing newer syntax than the source uses.
const DOCUMENTATION_TARGETS = ["chrome60", "edge79", "firefox60", "safari11"];

const minifyDocumentationCSS = async (css) =>
  (
    await esbuild.transform(css, {
      loader: "css",
      minify: true,
      target: DOCUMENTATION_TARGETS,
    })
  ).code;

module.exports =
  ({ source, destination }) =>
  async (changedPath) => {
    const build = bundlesFor(changedPath);

    const cssFilePaths = recursiveReadDir(source).filter((i) =>
      i.endsWith(".css")
    );

    const dashboardFiles = cssFilePaths.filter((i) =>
      i.includes("/dashboard/")
    );

    // CodeMirror's stylesheet comes from npm and goes first, so Blot's
    // overrides in dashboard/template/css/codemirror-theme.css win.
    const codeMirrorCSS = require.resolve("codemirror/lib/codemirror.css");
    const documentationFiles = cssFilePaths.filter(
      (i) =>
        !dashboardFiles.includes(i) && !isExcludedFromDocumentationBundle(i)
    );

    if (build.documentation) {
      const documentationCSS = await minifyDocumentationCSS(
        await concatenate(documentationFiles)
      );
      // The finder's fonts stay in the bundle: every page's <code> uses them
      const finderFontsCSS = await buildFinderCSS(FINDER_FONTS);
      const fullDocumentationCSS = documentationCSS + "\n" + finderFontsCSS;
      await fs.writeFile(
        join(destination, "documentation.min.css"),
        fullDocumentationCSS
      );
      console.log(
        clfdate(),
        "documentation.min.css built: ",
        prettySize(Buffer.byteLength(fullDocumentationCSS, "utf8") / 1024)
      );
    }

    // The windows' stylesheets, after the bundle as they were at its end:
    // the finder's, then pane's (all three OS skins; the head script picks
    // one by <html data-os>). A page loads each only if it has one of its
    // windows (documentation/windows-stylesheet.js).
    // Neither comes from the views: a full build makes them, and an edit to
    // pane's stylesheets or icons.
    if (build.windows) {
      const finderCSS = await buildFinderCSS(
        (await fs.readdir(join(__dirname, "../tools/finder/css"))).filter(
          (name) => name.endsWith(".css") && !FINDER_FONTS.includes(name)
        )
      );
      const paneCSS = paneStyles.build();
      for (const [path, css] of [
        [FINDER_STYLESHEET, finderCSS],
        [PANE_STYLESHEET, paneCSS],
      ]) {
        await fs.writeFile(join(destination, path), css);
        console.log(
          clfdate(),
          path + " built: ",
          prettySize(Buffer.byteLength(css, "utf8") / 1024)
        );
      }
    }

    // Dashboard pages load dashboard.min.css alone: the shared base and
    // components from css/ and partials/, then the dashboard's own CSS.
    const sharedFiles = DASHBOARD_SHARED_FILES.map((file) =>
      join(source, file)
    );
    const editorFiles = dashboardFiles.filter(isTemplateEditorFile);
    if (build.dashboard) {
      const dashboardCSS = await mergeCSSFiles([
        ...sharedFiles,
        ...dashboardFiles.filter((i) => !isTemplateEditorFile(i)),
      ]);
      await fs.writeFile(
        join(destination, "dashboard.min.css"),
        dashboardCSS.styles
      );
      console.log(
        clfdate(),
        "dashboard.min.css built: ",
        prettySize(dashboardCSS.stats.minifiedSize / 1024)
      );
    }

    // The template editor's pages also load template-editor.min.css
    if (build.editor) {
      const editorCSS = await mergeCSSFiles([codeMirrorCSS, ...editorFiles], {
        callouts: false,
      });
      await fs.writeFile(
        join(destination, "template-editor.min.css"),
        editorCSS.styles
      );
      console.log(
        clfdate(),
        "template-editor.min.css built: ",
        prettySize(editorCSS.stats.minifiedSize / 1024)
      );
    }

    // The brochure's template pages load template-customise.min.css with
    // its script. The dashboard's tokens these use are set for them in
    // css/blot.css (.template-customise).
    if (build.customise) {
      const customiseCSS = await mergeCSSFiles(
        CUSTOMISE_FILES.map((file) => join(source, file)),
        { callouts: false }
      );
      await fs.writeFile(
        join(destination, "template-customise.min.css"),
        customiseCSS.styles
      );
      console.log(
        clfdate(),
        "template-customise.min.css built: ",
        prettySize(customiseCSS.stats.minifiedSize / 1024)
      );
    }
  };

module.exports.bundlesFor = bundlesFor;

// The files in order, then callouts.css from app/build/plugins/callouts
const concatenate = async (files, { callouts = true } = {}) => {
  const cssContents = await Promise.all(
    files.map((file) => fs.readFile(file, "utf-8"))
  );

  const calloutsCSS = await fs.readFile(
    join(__dirname, "../../../app/build/plugins/callouts/public.css"),
    "utf-8"
  );

  return cssContents.join("\n\n") + (callouts ? "\n" + calloutsCSS : "");
};

const mergeCSSFiles = async (files, options) =>
  new CleanCSS({ level: 2 }).minify(await concatenate(files, options));
