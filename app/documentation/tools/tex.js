const katex = require("katex");
const { TEX_STYLESHEET_PATH } = require("../build/pageSpecificAssets");
const OPEN_TAG = "\\(";
const CLOSE_TAG = "\\)";
const TEX_STYLESHEET =
  '<link rel="stylesheet" type="text/css" href="{{#cdn}}' +
  TEX_STYLESHEET_PATH +
  '{{/cdn}}">';

module.exports = ($) => {
  let hadTex = false;

  $(":root").each(function () {
    findTextNodes(this);
  });

  // Inject stylesheet to render TeX. Documentation pages are usually body
  // fragments (no <head>), so fall back to prepending the link.
  if (hadTex) {
    if ($("head").length) {
      $("head").append(TEX_STYLESHEET);
    } else {
      $.root().prepend(TEX_STYLESHEET);
    }
  }

  // This text does not contain LaTeX
  function has_TeX(text) {
    return text.indexOf(OPEN_TAG) !== -1 && text.indexOf(CLOSE_TAG) !== -1;
  }

  function render(text) {
    let TeX = text.slice(
      text.indexOf(OPEN_TAG) + OPEN_TAG.length,
      text.indexOf(CLOSE_TAG)
    );

    TeX = katex.renderToString(TeX, { throwOnError: false, strict: false });

    text =
      text.slice(0, text.indexOf(OPEN_TAG)) +
      TeX +
      text.slice(text.indexOf(CLOSE_TAG) + CLOSE_TAG.length);

    hadTex = true;

    return text;
  }

  function findTextNodes(node) {
    $(node)
      .contents()
      .each(function () {
        const childNode = this;

        if (childNode.type === "text") {
          let text = childNode.data;

          if (has_TeX(text)) {
            while (has_TeX(text)) {
              try {
                text = render(text);
              } catch (e) {
                break;
              }
            }
            $(childNode).replaceWith(text);
          }
        } else {
          findTextNodes(childNode);
        }
      });
  }
};
