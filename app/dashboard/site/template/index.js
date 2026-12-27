const Express = require("express");
const TemplateEditor = new Express.Router();
const formJSON = require("../../util/formJSON");
const Template = require("../../../models/template");
const Blog = require("../../../models/blog");
const { ZipArchive } = require("archiver");
const duplicateTemplate = require("./save/duplicate-template");
const persistTemplateUpdate = require("./save/persist-template-update");
const keepType = require("./save/keep-type");
const removeTemplateAssetsIfUnreferenced =
  require("./save/upload-image").removeTemplateAssetsIfUnreferenced;
const { getTemplate } = require("./load/template");
const loadFavicon = require("./load/favicon");
const syntaxHighlighterPreview = require("./syntax-highlighter-preview");
const previewState = require("./preview-state");
const clfdate = require("../../../helper/clfdate");
const makeSlug = require("../../../helper/makeSlug");
const holdFolderLock =
  require("../../../models/template/withFolderLock").holdForRequest;
const photoMaskOptions = require("./load/photo-mask-options");
const { isAjaxRequest } = require("./save/ajax-response");

function faviconFileDrop(res) {
  return {
    fileDrop: {
      id: "favicon-upload",
      name: "favicon",
      accept: "image/*,.svg",
      inputAttribute: "data-favicon-input",
      ariaLabel: "Choose a favicon",
      noun: "favicon",
      selectedLabel: "Selected favicon",
      title: res.locals.favicon
        ? "Upload a different favicon"
        : "Upload a favicon",
    },
  };
}

function loadFaviconForProfileImage(req, res, next) {
  return req.params.key === "profile_image"
    ? loadFavicon(req, res, next)
    : next();
}

// Validation errors (status 4xx) already say what is wrong with the upload;
// anything else is logged and replaced with a generic message.
function handleImageUploadError(error, req, res, next) {
  if (req.params.key !== "profile_image") return next(error);

  const expected = error && error.status >= 400 && error.status < 500;
  if (!expected) {
    console.log(
      clfdate(),
      "profileImage",
      "Upload failed",
      req.blog && req.blog.id,
      req.params.templateSlug,
      error && (error.stack || error.message || error)
    );
  }

  const message = expected
    ? error.message
    : "We couldn't save your photo. Please try again.";
  if (isAjaxRequest(req))
    return res.status(expected ? error.status : 500).json({ error: message });
  return res.message(
    (req.body && req.body.redirect) ||
      `${res.locals.base}/images/${req.params.key}`,
    new Error(message)
  );
}

// /template/default and /template/default/... redirect to the installed template's slug
// so docs can deep link to e.g. /sites/gitt/template/default/links
TemplateEditor.use("/default", (req, res, next) => {
  const slug = res.locals.template?.slug;
  // When the installed template's own slug is literally "default" (the user
  // named a local template "default") there is nothing to disambiguate: fall
  // through to the /:templateSlug route, which loads it directly. Redirecting
  // here would point /template/default at itself and loop until the browser
  // bails with ERR_TOO_MANY_REDIRECTS.
  if (!slug || slug === "default") return next();
  const pathSuffix = req.path || "";
  res.redirect(`${res.locals.base}/template/${slug}${pathSuffix}`);
});

TemplateEditor.param("viewSlug", require("./load/template-views"));

TemplateEditor.param("viewSlug", require("./load/template-view"));

TemplateEditor.param("templateSlug", require("./load/template"));

// A change to a template kept in the blog folder is stored in Redis and then
// written to the folder. A sync that holds the folder lock builds templates
// from the old folder files just before it releases, which would overwrite
// the stored change and then get written back. So take the lock before the
// request changes anything, and hold it until the response is sent. Turning
// local editing on or off moves files too, so it always takes the lock.
TemplateEditor.param("templateSlug", function (req, res, next, slug) {
  if (req.method === "GET" || req.method === "HEAD") return next();

  if (/\/local-editing\/?(\?|$)/.test(req.originalUrl)) {
    return holdFolderLock(req, res, next);
  }

  // /template/:slug shows the SITE original while the blog's own copy is in
  // the folder, but saves made there land on that copy (see fork-if-needed)
  // (a failed lookup is the same as no template)
  getTemplate(req.blog.id, makeSlug(slug))
    .catch(function () {})
    .then(function (own) {
      if (
        (own && own.localEditing) ||
        (req.template && req.template.localEditing)
      ) {
        return holdFolderLock(req, res, next);
      }
      next();
    });
});

TemplateEditor.use((req, res, next) => {
  res.locals.layout = "dashboard/template/layout";
  res.locals.templateEditorCSS = true;
  res.locals.dashboardBase = res.locals.base;
  res.locals.selected = { ...res.locals.selected, template: "is-active" };
  res.locals.siteDashboardSidebarClass =
    "dashboard-sidebar dashboard-sidebar--site";
  next();
});

// Load templates for the sidebar
// Before the template list below: an image request needs only this template
TemplateEditor.get(
  "/:templateSlug/screenshot",
  require("./templates").screenshot
);

TemplateEditor.use(require("./templates"));

TemplateEditor.get("/", (req, res) => {
  // The list needs no editor scripts; fetch them for the next page instead
  res.locals.templateOverviewPage = true;
  res.locals.templateEditorCSS = false;
  res.render("dashboard/template");
});

TemplateEditor.route("/new")
  .get((req, res) => {
    // Upload and copy forms only: no editor scripts or styles
    res.locals.templateOverviewPage = true;
    res.locals.templateEditorCSS = false;
    res.locals.breadcrumbs.add("New", "new");
    res.locals.title = "Create a template";
    res.render("dashboard/template/new");
  })
  .post((req, res, next) => {
    Template.create(req.blog.id, req.body.name).then((template) => {
      res.redirect(req.baseUrl + "/" + template.slug);
    }, next);
  });

// Creates a template from a dropped folder or zip file. Two path segments, so
// it cannot be captured by the single-segment /:templateSlug route below.
TemplateEditor.post("/new/upload", require("./save/upload-template"));

TemplateEditor.route("/:templateSlug/install")
  .get(function (req, res) {
    res.locals.title = `Install - ${req.template.displayName}`;
    res.locals.selected = { ...res.locals.selected, install: "selected" };
    res.render("dashboard/template/install");
  })
  .post(function (req, res, next) {
    const templateID = req.body.template;
    const log = typeof req.log === "function" ? req.log : function () {};

    if (typeof templateID !== "string") {
      const err = new TypeError("Invalid template ID");
      err.status = 400;
      return next(err);
    }

    const ownerPrefix = `${req.blog.id}:`;
    if (
      !templateID.startsWith("SITE:") &&
      !templateID.startsWith(ownerPrefix)
    ) {
      const err = new Error("No permission to install template");
      err.status = 403;
      return next(err);
    }

    const updates = { template: templateID };
    log("Installing template", templateID);
    Blog.set(req.blog.id, updates).then(function () {
      log("Installed template", templateID);
      log("Removing enabled from local templates");

      Template.removeEnabledFromAllTemplates(req.blog.id).then(
        function () {
          log("Removed enabled from local templates");
          redirect();
        },
        function (removeErr) {
          log("Removed enabled from local templates");
          console.warn(
            "Failed to remove enabled from local templates after install",
            req.blog.id,
            removeErr
          );
          redirect();
        }
      );

      function redirect() {
        res.redirect(
          "/sites/" +
            req.blog.handle +
            "/template/" +
            encodeURIComponent(req.params.templateSlug)
        );
      }
    }, next);
  });

function prepareTemplateUpdate(req, res, next) {
  const body = formJSON(req.body, Template.metadataModel);
  const newLocals = body.locals;
  const newPartials = body.partials;
  const locals = req.template.locals;
  const partials = req.template.partials;

  for (const local in locals) {
    if (typeof locals[local] === "boolean" && newLocals[local] !== undefined)
      newLocals[local] = newLocals[local] === "on";
  }

  for (const key in newLocals) {
    if (locals[key] && typeof locals[key] === "object") {
      for (const prop in newLocals[key]) {
        locals[key][prop] = keepType(newLocals[key][prop], [locals[key][prop]]);
      }
    } else {
      const options = locals[key + "_options"];
      locals[key] = keepType(
        newLocals[key],
        [locals[key]].concat(Array.isArray(options) ? options : [])
      );
    }
  }

  for (const key in newPartials) partials[key] = newPartials[key];

  req.locals = locals;
  req.partials = partials || {};

  next();
}

TemplateEditor.route("/:templateSlug")
  .all(require("./load/font-inputs"))
  .all(require("./load/syntax-highlighter"))
  .all(require("./load/color-inputs"))
  .all(require("./load/presets"))
  .all(require("./load/url-inputs"))
  .all(require("./load/image-inputs"))
  .get(require("./load/folder-input"))
  .all(require("./load/favicon"))
  .all(require("./load/index-inputs"))
  .all(require("./load/sort-input"))
  .all(require("./load/navigation-inputs"))
  .all(require("./load/dates"))
  .post(
    require("./save/fork-if-needed"),
    prepareTemplateUpdate,
    require("./save/layout-inputs"),
    require("./save/folder-root"),
    persistTemplateUpdate
  )
  .get(function (req, res) {
    res.locals.selected = { ...res.locals.selected, settings: "selected" };
    previewState(req, res);
    res.render("dashboard/template/settings");
  });

TemplateEditor.route("/:templateSlug/uploads/:key")
  .get(require("./load/url-inputs"), function (req, res, next) {
    res.locals.upload = res.locals.uploads.find(
      (i) => i.key === req.params.key
    );
    if (!res.locals.upload) return next();
    res.locals.title = `${res.locals.upload.label} - ${req.template.displayName}`;
    res.locals.selected = { ...res.locals.selected, settings: "selected" };
    res.render("dashboard/template/controls/upload-form");
  })
  .post(require("./save/fork-if-needed"), require("./save/upload-local"));

TemplateEditor.route("/:templateSlug/images/:key")
  .get(
    require("./load/image-inputs"),
    loadFaviconForProfileImage,
    function (req, res, next) {
      res.locals.image = res.locals.images.find(
        (item) => item.key === req.params.key
      );
      if (!res.locals.image) return next();
      res.locals.image.isProfileImage =
        res.locals.image.key === "profile_image";
      if (res.locals.image.isProfileImage) {
        res.locals.siteTitle = req.blog.title;
        res.locals.image.maskOptions = photoMaskOptions(
          res.locals.image.value && res.locals.image.value.mask
        );
        res.locals.fileDrop = {
          id: "profile-image-upload",
          name: "image",
          accept: "image/*",
          inputAttribute: "data-crop-input",
          ariaLabel: "Choose a photo",
          noun: "photo",
          selectedLabel: "Selected photo",
          title: res.locals.image.value
            ? "Upload a different photo"
            : "Upload a photo",
        };
        res.locals.faviconFileDrop = faviconFileDrop(res);
        res.locals.faviconReturnURL = `${res.locals.base}/images/profile_image`;
      }
      res.locals.title = `${res.locals.image.label} - ${req.template.displayName}`;
      res.locals.selected = { ...res.locals.selected, settings: "selected" };
      res.render("dashboard/template/controls/image-form");
    }
  )
  .post(
    require("./load/image-inputs"),
    loadFaviconForProfileImage,
    require("./save/preflight-image"),
    require("./save/fork-if-needed"),
    require("./save/upload-image"),
    handleImageUploadError
  );

// The favicon form sits on the profile image page when the template has a
// profile image; templates with a favicon but no profile image get it alone
TemplateEditor.route("/:templateSlug/favicon")
  .get(require("./load/image-inputs"), loadFavicon, function (req, res, next) {
    const hasProfileImage = (res.locals.images || []).some(
      (image) => image.key === "profile_image"
    );
    if (hasProfileImage) {
      return res.redirect(`${res.locals.base}/images/profile_image`);
    }
    if (!res.locals.favicon_supported) return next();

    res.locals.siteTitle = req.blog.title;
    res.locals.faviconFileDrop = faviconFileDrop(res);
    res.locals.faviconReturnURL = `${res.locals.base}/favicon`;
    res.locals.title = `Favicon - ${req.template.displayName}`;
    res.locals.selected = { ...res.locals.selected, settings: "selected" };
    res.render("dashboard/template/favicon");
  })
  .post(require("./save/fork-if-needed"), require("./save/upload-favicon"));

// Catch-all for /uploads/ without a key - redirect to template settings
// This must come AFTER the specific route above
TemplateEditor.get("/:templateSlug/uploads", function (req, res) {
  res.redirect(res.locals.base || `${req.baseUrl}/${req.params.templateSlug}`);
});

TemplateEditor.route("/:templateSlug/syntax-highlighter")
  .all(require("./load/font-inputs"))
  .all(require("./load/syntax-highlighter"))
  .post(
    require("./save/fork-if-needed"),
    prepareTemplateUpdate,
    require("./save/layout-inputs"),
    persistTemplateUpdate
  )
  .get(function (req, res) {
    res.locals.selected = { ...res.locals.selected, settings: "selected" };
    res.locals.title = `Syntax highlighter - ${req.template.displayName}`;
    res.locals.syntaxHighlighterPreview = syntaxHighlighterPreview;
    res.render("dashboard/template/syntax-highlighter");
  });

TemplateEditor.route("/:templateSlug/local-editing")
  .get(require("./load/template-views"), function (req, res) {
    res.locals.enabled = req.template.localEditing;
    res.locals.selected = {
      ...res.locals.selected,
      source: "selected",
      local_editing: "selected",
    };
    res.locals.title = `Local editing - ${req.template.displayName}`;
    res.render("dashboard/template/source-code/local-editing");
  })
  .post(require("./save/fork-if-needed"), function (req, res, next) {
    if (req.template.localEditing) {
      Template.removeFromFolder(req.blog.id, req.template.id)
        .catch(function () {})
        .then(function () {
          Template.setMetadata(req.template.id, { localEditing: false }).then(
            function () {
              res.message(
                "/sites/" +
                  req.blog.handle +
                  "/template/" +
                  req.template.id.split(":").slice(1).join(":") +
                  "/source-code",
                "Moved template from your folder"
              );
            },
            next
          );
        });
    } else {
      require("./save/enable-local-editing")(req, res, next);
    }
  });

TemplateEditor.route("/:templateSlug/download-zip").get(
  async function (req, res) {
    // create a zip file of the template on the fly and send it to the user
    // then in a streaming fashion, append the files to the zip file
    // then send the zip file to the user
    res.setHeader(
      "Content-Disposition",
      `attachment; filename=${req.template.slug}-template.zip`
    );
    res.setHeader("Content-Type", "application/zip");

    const archive = new ZipArchive({
      zlib: { level: 9 }, // Sets the compression level.
    });

    // Handle errors
    archive.on("error", function (err) {
      res.status(400).send({ error: err.message });
    });

    // Pipe the archive data to the response.
    archive.pipe(res);

    let result;

    try {
      result = await Template.getAllViews(req.template.id);
    } catch (err) {
      return res.status(400).send({ error: err.message });
    }

    const views = result && result.views;
    const template = result && result.metadata;

    if (!views || !template)
      return res.status(400).send({ error: "No template views" });

    // Add the views to the archive
    for (const view in views) {
      archive.append(views[view].content, { name: view });
    }

    const package = Template.package.generate(req.blog.id, template, views);

    // append the template JSON as 'package.json'
    archive.append(package, { name: "package.json" });

    // Finalize the archive
    archive.finalize();
  }
);

TemplateEditor.route("/:templateSlug/duplicate")
  .get(function (req, res) {
    res.locals.title = `Copy - ${req.template.displayName}`;
    res.locals.selected = { ...res.locals.selected, duplicate: "selected" };
    res.render("dashboard/template/duplicate");
  })
  .post(async (req, res, next) => {
    try {
      const template = await duplicateTemplate({
        owner: req.blog.id,
        template: req.template,
      });

      res.message(
        "/sites/" +
          req.blog.handle +
          "/template/" +
          template.id.split(":").slice(1).join(":"),
        "Copied template “" + template.name + "”"
      );
    } catch (err) {
      next(err);
    }
  });

TemplateEditor.route("/:templateSlug/rename")
  .get(function (req, res) {
    res.locals.title = `Rename - ${req.template.displayName}`;
    res.locals.selected = { ...res.locals.selected, rename: "selected" };
    res.render("dashboard/template/rename");
  })
  .post(function (req, res, next) {
    if (req.template.localEditing) {
      return next(
        new Error(
          "You cannot rename a locally edited template — rename its folder instead"
        )
      );
    }

    Template.setMetadata(req.template.id, { name: req.body.name }).then(
      () => res.message(res.locals.base, "Renamed template!"),
      next
    );
  });

TemplateEditor.route("/:templateSlug/links")
  .get(require("../load/menu"), function (req, res) {
    res.locals.title = `Links - ${req.template.displayName}`;
    res.locals.selected = { ...res.locals.selected, settings: "selected" };
    res.render("dashboard/template/links");
  })
  .post(function (req, res, next) {
    res.message(res.locals.base, "Saved links!");
  });

TemplateEditor.route("/:templateSlug/photo")
  .get(require("./load/favicon"), function (req, res) {
    res.locals.title = `Photo - ${req.template.displayName}`;
    res.locals.selected = { ...res.locals.selected, settings: "selected" };
    res.locals.photoPath = `${req.baseUrl}/${encodeURIComponent(req.params.templateSlug)}/photo`;
    res.render("dashboard/template/photo");
  })
  .post(require("./load/favicon"), require("./save/photo"));

// The blog's own template by its id (an older one's id need not be makeID of
// its slug). For a template the blog doesn't own, such as a SITE template,
// the blog's template of the same name, as before.
function dropTemplate(req) {
  if (req.template.owner === req.blog.id)
    return Template.drop.byID(req.blog.id, req.template.id);

  return Template.drop(
    req.blog.id,
    req.template.id.split(":").slice(1).join(":")
  );
}

TemplateEditor.route("/:templateSlug/delete")
  .get(function (req, res, next) {
    res.locals.title = `Delete - ${req.template.displayName}`;
    res.locals.selected = {
      ...res.locals.selected,
      templateDelete: "selected",
    };
    res.render("dashboard/template/delete");
  })
  .post(async function (req, res, next) {
    if (req.template.id === req.blog.template) {
      return next(new Error("You cannot delete your live template"));
    }
    const imageLocals = Object.values(req.template.locals || {})
      .filter((value) => value && value.url)
      .map((value) => ({
        ...value,
        thumbnails: Object.fromEntries(
          Object.entries(value.thumbnails || {}).map(([name, thumbnail]) => [
            name,
            { ...thumbnail },
          ])
        ),
      }));

    try {
      // A template which isn't in the folder has nothing to remove there
      await Template.removeFromFolder(req.blog.id, req.template.id).catch(
        () => {}
      );
      await dropTemplate(req);
      await removeTemplateAssetsIfUnreferenced({ blog: req.blog }, imageLocals);
    } catch (err) {
      return next(err);
    }

    const currentTemplateIDSlug = req.blog.template
      .split(":")
      .slice(1)
      .join(":");

    res.message(
      res.locals.dashboardBase + "/template/" + (currentTemplateIDSlug || ""),
      "Deleted template “" + req.template.displayName + "”"
    );
  });

TemplateEditor.route("/:templateSlug/reset")
  .get(function (req, res, next) {
    res.locals.title = `Reset - ${req.template.displayName}`;
    res.locals.selected = { ...res.locals.selected, reset: "selected" };
    res.render("dashboard/template/reset");
  })
  .post(function (req, res, next) {
    const idSlug = req.template.id.split(":").slice(1).join(":");
    const imageLocals = Object.values(req.template.locals || {})
      .filter((value) => value && value.url)
      .map((value) => ({
        ...value,
        thumbnails: Object.fromEntries(
          Object.entries(value.thumbnails || {}).map(([name, thumbnail]) => [
            name,
            { ...thumbnail },
          ])
        ),
      }));

    const finishReset = () => {
      removeTemplateAssetsIfUnreferenced({ blog: req.blog }, imageLocals)
        .then(() => {
          res.message(
            res.locals.dashboardBase +
              (req.template.localEditing ? "/template-folder/" : "/template/") +
              idSlug,
            "Reset template “" + req.template.displayName + "”"
          );
        })
        .catch(next);
    };

    // Its ID stays the same, so a site it is installed on needs no change
    if (req.template.localEditing) {
      return Template.resetInFolder(req.blog.id, req.template.id).then(
        finishReset,
        next
      );
    }

    // work out if this template is currently installed on this site
    dropTemplate(req).then(function () {
      if (req.blog.template === req.template.id) {
        Blog.set(req.blog.id, { template: "SITE:" + idSlug }).then(function () {
          finishReset();
        }, next);
      } else {
        finishReset();
      }
    }, next);
  });

TemplateEditor.use("/:templateSlug/source-code", require("./source-code"));

module.exports = TemplateEditor;
