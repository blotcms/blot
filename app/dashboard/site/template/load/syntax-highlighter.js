const Themes = require("../../../../blog/static/syntax-highlighter");
const font = require("./util/font");

module.exports = function (req, res, next) {
  if (!Object.keys(req.template.locals).includes("syntax_highlighter"))
    return next();

  // Only the theme's id is read from the template's setting (a shared
  // template keeps its settings); the theme's CSS printed into the page comes
  // from Blot's own list
  res.locals.syntax_themes = {
    key: "syntax_highlighter",
    value: {
      ...(Themes.find(
        ({ id }) => id === req.template.locals.syntax_highlighter.id
      ) || {}),
      background: Themes.find(
        ({ id }) => id === req.template.locals.syntax_highlighter.id
      )?.background,
      colors:
        Themes.find(
          ({ id }) => id === req.template.locals.syntax_highlighter.id
        )
          ?.colors.slice(1)
          .map((color) => {
            return { color };
          }) || [],
    },
    font: req.template.locals.syntax_highlighter_font
      ? {
          ...font(
            "syntax_highlighter_font",
            req.template.locals.syntax_highlighter_font
          ),
          label: "Font",
          // The font picker sits below the Code theme control, so a separate
          // visible Font label is redundant here.
          singleFontInput: true,
        }
      : null,
    label: "Code",
    options: Themes.map((option) => {
      return {
        selected:
          req.template.locals.syntax_highlighter.id &&
          option.id === req.template.locals.syntax_highlighter.id
            ? "selected"
            : "",
        background: option.background,
        color: option.colors[0],
        colors: option.colors.slice(1).map((i) => {
          return { color: i };
        }),
        tags: option.tags.map((tag) => {
          return { tag };
        }),
        name: option.name,
        id: option.id,
      };
    }),
  };
  next();
};
