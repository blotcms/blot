const { build } = require("esbuild");
const fs = require("fs-extra");
const { join } = require("path");
const clfdate = require("../../helper/clfdate");

module.exports =
  ({ source, destination }) =>
  async () => {
    await build({
      entryPoints: [join(source, "js/documentation.js")],
      bundle: true,
      minify: true,
      target: "es6",
      outfile: join(destination, "documentation.min.js"),
    });

    console.log(clfdate(), "built documentation.min.js");

    // The homepage's templates carousel, in its own bundle so only the
    // homepage (index.html) loads it
    await build({
      entryPoints: [join(source, "js/home-carousel.js")],
      bundle: true,
      minify: true,
      target: "es6",
      outfile: join(destination, "home-carousel.min.js"),
    });

    console.log(clfdate(), "built home-carousel.min.js");

    // hls.js plays the video (js/watch.js) in browsers that can't play HLS
    // themselves. Its light build leaves out subtitles, alternate audio and
    // DRM, which the video doesn't use. js/watch.js loads it only when
    // someone points at or opens the video, so no page carries it
    await fs.copy(
      require.resolve("hls.js/dist/hls.light.min.js"),
      join(destination, "hls.min.js")
    );

    console.log(clfdate(), "copied hls.min.js");

    // The template pages' colours and fonts to try, with the template
    // editor's controls: js/template-modal.js loads it when a page that has
    // them is shown, so the rest of the brochure doesn't carry its colour
    // picker
    await build({
      entryPoints: [join(source, "js/template-customise.js")],
      bundle: true,
      minify: true,
      target: "es6",
      outfile: join(destination, "template-customise.min.js"),
    });

    console.log(clfdate(), "built template-customise.min.js");

    await build({
      entryPoints: [join(source, "js/dashboard.js")],
      bundle: true,
      minify: true,
      target: "es6",
      outfile: join(destination, "dashboard.min.js"),
    });

    console.log(clfdate(), "built dashboard.min.js");

    // The folder picker for pages outside the template editor (the
    // importers), in its own bundle so other dashboard pages don't carry it
    await build({
      entryPoints: [join(source, "js/folder-picker-page.js")],
      bundle: true,
      minify: true,
      target: "es6",
      outfile: join(destination, "folder-picker.min.js"),
    });

    console.log(clfdate(), "built folder-picker.min.js");

    // Middle truncation runs inline at the end of each dashboard page, not in
    // the deferred bundle, so the first paint already shows the shortened
    // text. It goes in as a partial (partials/footer.html includes it).
    const truncate = await build({
      entryPoints: [join(source, "js/truncate.js")],
      bundle: true,
      minify: true,
      target: "es6",
      write: false,
    });
    const truncateScript = truncate.outputFiles[0].text.trim();
    // Mustache would read "{{" as a tag and "</script" would end the element
    if (/\{\{|<\/script/i.test(truncateScript)) {
      throw new Error(
        "truncate.js can't be inlined: its output has {{ or </script"
      );
    }
    await fs.outputFile(
      join(destination, "partials/truncate-script.html"),
      "<script>" + truncateScript + "</script>\n"
    );

    console.log(clfdate(), "built partials/truncate-script.html");

    // Sign up's wait for Apple Pay starts inline, inside the form, before
    // the page is drawn (dashboard/sign-up/index.html)
    const applePayWait = await build({
      entryPoints: [join(source, "js/apple-pay-wait-inline.js")],
      bundle: true,
      minify: true,
      target: "es6",
      write: false,
    });
    const applePayWaitScript = applePayWait.outputFiles[0].text.trim();
    if (/\{\{|<\/script/i.test(applePayWaitScript)) {
      throw new Error(
        "apple-pay-wait-inline.js can't be inlined: its output has {{ or </script"
      );
    }
    await fs.outputFile(
      join(destination, "partials/apple-pay-wait-script.html"),
      "<script>" + applePayWaitScript + "</script>\n"
    );

    console.log(clfdate(), "built partials/apple-pay-wait-script.html");

    await build({
      entryPoints: [join(source, "dashboard/template/js/index.js")],
      bundle: true,
      minify: true,
      target: "es6",
      outfile: join(destination, "template-editor.min.js"),
    });

    console.log(clfdate(), "built template-editor.min.js");

    await build({
      entryPoints: [
        join(source, "dashboard/template/js/source-code-editor.js"),
      ],
      bundle: true,
      minify: true,
      target: "es6",
      outfile: join(destination, "js/template-source-editor.min.js"),
    });

    console.log(clfdate(), "built template-source-editor.min.js");
  };
