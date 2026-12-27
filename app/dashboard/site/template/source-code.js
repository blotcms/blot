const Express = require("express");
const SourceCode = new Express.Router();
const Template = require("../../../models/template");
const formJSON = require("../../util/formJSON");
const extend = require("../../../helper/extend");
const writeChangeToFolder = require("./save/writeChangeToFolder");
const previewReload = require("../../../helper/publishPreviewReload");
const isReadme = require("../../../models/template/util/isReadme");
const improveJSONErrorMessage = require("../../../models/template/util/improveJSONErrorMessage");
const improveMustacheErrorMessage = require("../../../models/template/util/improveMustacheErrorMessage");

// Sends the editor a plain message to show, rather than a page. The status is
// never 500 by default: the proxy replaces the body of one with a page that
// says the whole service is offline (proxy/config/reverse-proxy-base.conf), and
// nearly all of these are mistakes in the file being saved.
function sendPlainError(res, err, message) {
  const status = err.status || err.statusCode || 400;
  if (!err.status) console.error("Error saving a template file:", err);
  res.status(status);
  // The message can quote the file, so it must never be read as HTML
  res.set("Content-Type", "text/plain");
  res.set("X-Content-Type-Options", "nosniff");
  res.send(message || err.message || "An error occurred");
}

SourceCode.param("viewSlug", require("./load/template-views"));
SourceCode.param("viewSlug", require("./load/template-view"));
// The file is the breadcrumbs' last part: Template › Blog › entry.html
SourceCode.param("viewSlug", (req, res, next) => {
  if (req.view) {
    res.locals.breadcrumbs.add(
      req.view.name,
      `${res.locals.base}/source-code/${req.view.nameEncoded}/edit`
    );
  }
  next();
});

SourceCode.use((req, res, next) => {
  res.locals.selected = { ...res.locals.selected, source: "selected" };

  next();
});

SourceCode.route("/")
  .get(require("./load/template-views"))
  .get(function (req, res) {
    if (res.locals.views[0] && res.locals.views[0].name) {
      return res.redirect(
        res.locals.base +
          "/source-code/" +
          res.locals.views[0].nameEncoded +
          "/edit"
      );
    }

    // set the partial template 'yield' to 'template/source-code/edit'
    res.locals.layout = "dashboard/template/layout";
    res.locals.yield = "dashboard/template/source-code/edit";
    res.render("dashboard/template/source-code/layout");
  });

SourceCode.route("/create")
  .get(require("./load/template-views"))
  .get(function (req, res) {
    res.locals.selected = { ...res.locals.selected, create: "selected" };
    res.render("dashboard/template/source-code/create");
  })
  .post(require("./save/fork-if-needed"), function (req, res, next) {
    const name = String(req.body.name || "").trim();

    if (isPackage(name)) {
      return next(new Error("You cannot name a view package.json"));
    }

    // We recieve an error when the view doesn't exist
    // so don't exit in case of error here.
    Template.getView(req.template.id, name)
      .catch(function () {})
      .then(function (view) {
        view = view || {};

        const content = view.content || "";
        let url = view.url;

        // Determine the default URL for a new view:
        // foo.html -> /foo
        // foo.rss  -> /foo.rss
        // .html    -> /.html
        if (!url && name.endsWith(".html") && name.length > ".html".length) {
          url = "/" + name.slice(0, -1 * ".html".length);
        } else if (!url) {
          url = "/" + name;
        }

        return Template.setView(req.template.id, { name, url, content })
          .then(() => writeChangeToFolder(req.blog, req.template, { name }))
          .then(function () {
            res.redirect(
              res.locals.base +
                "/source-code/" +
                encodeURIComponent(name) +
                "/edit"
            );
          });
      })
      .catch(next);
  });

// Rows for the source textarea, which the first paint shows until the editor
// script replaces it, so the page is about as tall as it will be
function rowsFor(content) {
  const lines = String(content || "").split("\n").length;
  return Math.min(Math.max(lines, 1), 500);
}

// Views with no URL that can be visited directly (e.g. only parameterised
// patterns) have no preview, so send the visitor to the editor instead.
function renderViewPreview(req, res, mode) {
  if (!req.view.previewUrl) {
    return res.redirect(
      res.locals.base + "/source-code/" + req.view.nameEncoded + "/edit"
    );
  }

  req.view.activePreviewUrl = {
    preview: req.view.previewUrl,
    output: req.view.outputUrl,
    json: req.view.jsonUrl,
  }[mode];
  req.view.previewMode = {
    preview: "Preview",
    output: "Output",
    json: "JSON",
  }[mode];
  res.locals.selected = { ...res.locals.selected, [mode]: "selected" };
  res.locals.title = `${req.view.name} - ${req.template.displayName}`;
  res.locals.layout = "dashboard/template/layout";
  res.render("dashboard/template/source-code/preview");
}

SourceCode.route("/:viewSlug/preview").get(function (req, res) {
  renderViewPreview(req, res, "preview");
});

SourceCode.route("/:viewSlug/output").get(function (req, res) {
  renderViewPreview(req, res, "output");
});

SourceCode.route("/:viewSlug/json").get(function (req, res) {
  renderViewPreview(req, res, "json");
});

SourceCode.route("/:viewSlug/edit")
  .get(function (req, res) {
    req.view.formAction =
      res.locals.base + "/source-code/" + req.view.nameEncoded + "/edit";
    res.locals.selected = { ...res.locals.selected, edit: "selected" };
    req.view.rows = rowsFor(req.view.content);

    res.locals.title = `${req.view.name} - ${req.template.displayName}`;

    res.locals.layout = "dashboard/template/layout";
    res.render("dashboard/template/source-code/edit");
  })
  .post(require("./save/fork-if-needed"), function (req, res, next) {
    const view = formJSON(req.body, Template.viewModel);
    const sendError = (err) => sendPlainError(res, err);

    view.name = req.view.name;

    if (req.params.viewSlug === "package.json") {
      let parsed;
      try {
        parsed = JSON.parse(view.content);
      } catch (e) {
        return sendPlainError(
          res,
          e,
          improveJSONErrorMessage(e, view.content || "")
        );
      }
      Template.package.save(req.template.id, parsed).then(function (views) {
        views = views || {};

        Template.getMetadata(req.template.id).then(function (metadata) {
          const templateForSync = metadata || req.template;

          saveViews(req.template.id, views).then(function () {
            writeChangeToFolder(req.blog, templateForSync, view, {
              replacePackage: true,
            }).then(function () {
              // package.json is metadata, not a view file. Publish after the
              // locals and any view metadata from it are stored so an
              // open preview tab reloads.
              previewReload.publish(req.blog.id);
              if (res.locals.templateForked) {
                res.set("X-Template-Forked", "1");
              }
              res.send("Saved changes!");
            }, sendError);
          }, sendError);
        }, sendError);
      }, sendError);
    } else {
      Template.setView(req.template.id, view).then(
        function () {
          writeChangeToFolder(req.blog, req.template, view).then(function () {
            if (res.locals.templateForked) {
              res.set("X-Template-Forked", "1");
            }
            res.send("Saved changes!");
          }, sendError);
        },
        (err) =>
          sendPlainError(
            res,
            err,
            improveMustacheErrorMessage(err, view.content || "")
          )
      );
    }
  });

SourceCode.route("/:viewSlug/configure")
  .get(function (req, res) {
    // package.json and a README have no URL, locals or partials to configure
    if (req.params.viewSlug === "package.json" || isReadme(req.view.name)) {
      return res.redirect(
        res.locals.base + "/source-code/" + req.view.nameEncoded + "/edit"
      );
    }

    const allViews =
      (res.locals.getAllViews && res.locals.getAllViews.views) || {};
    const metadata = allViews[req.view.name] || {};

    let urlValue;

    if (Array.isArray(metadata.urlPatterns) && metadata.urlPatterns.length) {
      urlValue =
        metadata.urlPatterns.length === 1
          ? metadata.urlPatterns[0]
          : metadata.urlPatterns;
    }

    if (urlValue === undefined) {
      urlValue = metadata.url || req.view.url || "/" + req.view.name;
    }

    const locals = isPlainObject(metadata.locals) ? metadata.locals : {};
    const partials = isPlainObject(metadata.partials) ? metadata.partials : {};

    const configureData = {
      url: urlValue,
      locals,
      partials,
    };

    req.view.content = JSON.stringify(configureData, null, 2);
    req.view.editorMode = "javascript";
    req.view.rows = rowsFor(req.view.content);
    req.view.formAction =
      res.locals.base + "/source-code/" + req.view.nameEncoded + "/configure";
    res.locals.selected = { ...res.locals.selected, config: "selected" };

    res.locals.title = `${req.view.name} - ${req.template.displayName}`;
    res.locals.layout = "dashboard/template/layout";
    res.render("dashboard/template/source-code/configure");
  })
  .post(require("./save/fork-if-needed"), function (req, res) {
    const next = (err) => sendPlainError(res, err);

    if (req.params.viewSlug === "package.json") {
      return next(new Error("You cannot configure package.json"));
    }

    if (isReadme(req.view.name)) {
      return next(new Error("You cannot configure a README"));
    }

    if (!req.body || typeof req.body.content !== "string") {
      return next(new Error("Configuration must be a JSON object"));
    }

    let configuration;

    try {
      configuration = JSON.parse(req.body.content);
    } catch (err) {
      return sendPlainError(
        res,
        err,
        improveJSONErrorMessage(err, req.body.content)
      );
    }

    if (!isPlainObject(configuration)) {
      return next(new Error("Configuration must be a JSON object"));
    }

    const updates = { name: req.view.name };
    const allViews =
      (res.locals.getAllViews && res.locals.getAllViews.views) || {};
    const metadata = allViews[req.view.name] || {};
    const fallbackUrl = metadata.url || req.view.url || "/" + req.view.name;

    if (configuration.url === undefined || configuration.url === null) {
      updates.url = fallbackUrl;
    } else if (Array.isArray(configuration.url)) {
      if (!configuration.url.length) {
        return next(new Error("The provided `url` must not be empty"));
      }
      // Validate that all elements are strings (urlNormalizer will throw otherwise)
      const invalidTypeIndex = configuration.url.findIndex(
        (item) => typeof item !== "string"
      );
      if (invalidTypeIndex !== -1) {
        return next(
          new Error(
            `The provided \`url\` array must contain only strings, but found ${typeof configuration.url[invalidTypeIndex]} at index ${invalidTypeIndex}`
          )
        );
      }
      // Validate that all elements are non-empty (empty strings normalize to "" and make views unreachable)
      const emptyIndex = configuration.url.findIndex((item) => !item.trim());
      if (emptyIndex !== -1) {
        return next(
          new Error(
            `The provided \`url\` array must not contain empty or whitespace-only strings, but found empty string at index ${emptyIndex}`
          )
        );
      }
      updates.url = configuration.url;
    } else if (typeof configuration.url === "string") {
      // Treat empty/blank strings as missing to use fallback
      // Empty strings bypass normalization in setView and can make views unreachable
      const trimmedUrl = configuration.url.trim();
      if (!trimmedUrl) {
        updates.url = fallbackUrl;
      } else {
        updates.url = configuration.url;
      }
    } else {
      return next(new Error("The provided `url` must be a string or an array"));
    }

    const localsValue =
      configuration.locals === undefined
        ? metadata.locals || {}
        : configuration.locals;

    if (!isPlainObject(localsValue)) {
      return next(new Error("The provided `locals` must be an object"));
    }

    const partialsValue =
      configuration.partials === undefined
        ? metadata.partials || {}
        : configuration.partials;

    if (!isPlainObject(partialsValue)) {
      return next(new Error("The provided `partials` must be an object"));
    }

    updates.locals = localsValue;
    updates.partials = partialsValue;

    Template.setView(req.template.id, updates).then(function () {
      writeChangeToFolder(req.blog, req.template, updates).then(function () {
        if (res.locals.templateForked) {
          res.set("X-Template-Forked", "1");
        }

        res.send("Saved changes!");
      }, next);
    }, next);
  });

SourceCode.route("/:viewSlug/rename")
  .get(function (req, res, next) {
    if (req.params.viewSlug === "package.json") {
      return next(new Error("You cannot rename package.json"));
    }

    res.locals.title = `Rename - ${req.view.name} - ${req.template.displayName}`;
    res.locals.selected = { ...res.locals.selected, rename: "selected" };
    res.render("dashboard/template/source-code/rename");
  })
  .post(require("./save/fork-if-needed"), function (req, res, next) {
    if (req.params.viewSlug === "package.json") {
      return next(new Error("You cannot rename package.json"));
    }

    const view = formJSON(req.body, Template.viewModel);

    view.locals = view.locals || {};

    extend(view).and(req.view);

    // setView takes the url for the only one, which would drop the others
    if (Array.isArray(req.view.urlPatterns) && req.view.urlPatterns.length)
      view.url = req.view.urlPatterns;

    const newName = view.name;
    const oldName = req.params.viewSlug;

    if (isPackage(newName)) {
      return next(new Error("You cannot name a view package.json"));
    }

    // (a failed lookup is the same as no existing view)
    Template.getView(req.template.id, newName)
      .catch(function () {})
      .then(function (existingView) {
        if (existingView)
          return next(
            new Error("A view called " + newName + " already exists")
          );

        Template.setView(req.template.id, view)
          .then(() => Template.dropView(req.template.id, oldName))
          .then(() =>
            writeChangeToFolder(req.blog, req.template, view, {
              remove: [oldName],
            })
          )
          .then(function () {
            res.message(
              res.locals.base +
                "/source-code/" +
                encodeURIComponent(newName) +
                "/edit",
              "Saved changes!"
            );
          })
          .catch(next);
      });
  });

SourceCode.route("/:viewSlug/delete")
  .get(function (req, res) {
    res.locals.title = `Delete - ${req.view.name} - ${req.template.displayName}`;
    res.locals.selected = { ...res.locals.selected, fileDelete: "selected" };
    res.render("dashboard/template/source-code/delete");
  })
  .post(require("./save/fork-if-needed"), function (req, res, next) {
    Template.dropView(req.template.id, req.view.name)
      .then(() =>
        writeChangeToFolder(req.blog, req.template, req.view, {
          remove: [req.view.name],
        })
      )
      .then(function () {
        res.redirect(res.locals.base + "/source-code");
      })
      .catch(next);
  });

module.exports = SourceCode;

// Saves each view from package.json, one after the other.
async function saveViews(templateID, views) {
  for (const name of Object.keys(views)) {
    let view;

    try {
      view = await Template.getView(templateID, name);
    } catch (e) {
      // getView returns an error if the view does not exist
      // We want to be able to create new views using local editing
      // we so ignore this error, and create the view object as needed
    }

    view = view || {};
    view.name = view.name || name;
    for (const i in views[name]) view[i] = views[name][i];

    view.url = view.url || "/" + view.name;

    await Template.setView(templateID, view);
  }
}

// In any case, since most sync clients would take it for the template's own
function isPackage(name) {
  return String(name).trim().toLowerCase() === "package.json";
}

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
