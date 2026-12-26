const getView = require("./getView");
const isReadme = require("./util/isReadme");
const ensure = require("../../helper/ensure");
const parseTemplate = require("./parseTemplate");
const mergeRetrieve = require("./util/mergeRetrieve");
const {
  wrapFolderLinks,
  wrapInlinePartial,
} = require("./util/resolveFolderLinks");

module.exports = async function getPartials(
  blogID,
  templateID,
  partials,
  contextMap,
  parentContextPath,
  wrapOptions
) {
  ensure(blogID, "string").and(templateID, "string").and(partials, "object");

  if (!contextMap) contextMap = {};
  if (!parentContextPath) parentContextPath = "";

  const Entry = require("../entry");
  const allPartials = {};
  const retrieve = {};

  Object.keys(partials || {}).forEach(function (partialName) {
    // Keep any previously-discovered usage contexts for this partial.
    // Falling back to the parent context should only happen when no
    // context has been recorded yet.
    if (!contextMap[partialName] || !contextMap[partialName].length) {
      addContext(partialName, parentContextPath || "");
    }
  });

  function addContext(partialName, contextPath) {
    if (!contextMap[partialName]) contextMap[partialName] = [];
    if (contextMap[partialName].indexOf(contextPath) === -1) {
      contextMap[partialName].push(contextPath);
    }
  }

  function wrapInContext(content, contextPath) {
    if (!contextPath) return content || "";

    // contextPath segments are joined by parseTemplate.CONTEXT_SEPARATOR, so a
    // dotted section name ({{#author.posts}}) stays a single segment here and
    // is re-emitted as one {{#author.posts}} tag rather than nested sections.
    const segments = contextPath
      .split(parseTemplate.CONTEXT_SEPARATOR)
      .filter(Boolean);
    let wrapped = content || "";

    for (let i = segments.length - 1; i >= 0; i--) {
      wrapped =
        "{{#" + segments[i] + "}}" + wrapped + "{{/" + segments[i] + "}}";
    }

    return wrapped;
  }

  function parseRetrieveInContext(content, contextPath) {
    return parseTemplate(wrapInContext(content, contextPath)).retrieve || {};
  }

  // Merge only the context-independent dependencies out of a partial's stored
  // retrieve: real retrieve locals blot can fetch, user options, and cdn.
  // Skips bare non-local keys (e.g. `title`) so they don't leak to the top
  // level when the partial is used inside an entry section.
  function mergeStoredDependencies(target, viewRetrieve) {
    if (!viewRetrieve) return;

    const deps = {};

    Object.keys(viewRetrieve).forEach(function (key) {
      if (
        key === "cdn" ||
        key === "includeDraft" ||
        key === "filters" ||
        parseTemplate.isSystemRetrieveLocal(key)
      ) {
        deps[key] = viewRetrieve[key];
      }
    });

    mergeRetrieve(target, deps);
  }

  // A partial view's render source. getFullView passes wrapOptions when the
  // rendering blog owns the template: literal folder links are then wrapped
  // in {{#cdn}}, as in the view itself (util/resolveFolderLinks), and the
  // targets merged into retrieve.cdn. The contextual parse below still reads
  // the partial's own content.
  function renderSource(view) {
    if (!wrapOptions) return view.content;

    const wrapped = wrapFolderLinks(
      view.content,
      Object.assign({ viewName: view.name }, wrapOptions)
    );

    if (wrapped.targets.length)
      mergeRetrieve(retrieve, { cdn: wrapped.targets });

    return wrapped.content;
  }

  // Inline partials (strings in a view's partials, from package.json) get
  // the same treatment when the template is the blog's own. The manifest
  // collects their targets with the same call (util/updateCdnManifest).
  const includedInline = {};

  for (const i in partials) {
    if (!partials[i]) continue;

    allPartials[i] = partials[i];

    if (typeof partials[i] === "string") readInline(i, partials[i]);

    if (wrapOptions && typeof partials[i] === "string")
      allPartials[i] = wrapInline(partials[i]);
  }

  // What an inline partial needs, as for a partial view below: the locals it
  // names, and the partials it includes in turn
  function readInline(name, content) {
    contextMap[name].forEach(function (contextPath) {
      mergeRetrieve(retrieve, parseRetrieveInContext(content, contextPath));
    });

    const nested = mergePartialContexts(content, contextMap[name]);

    Object.keys(nested).forEach(function (nestedName) {
      includedInline[nestedName] = null;
      nested[nestedName].forEach(function (contextPath) {
        addContext(nestedName, contextPath);
      });
    });
  }

  function wrapInline(content) {
    const wrapped = wrapInlinePartial(content, wrapOptions.hosts);

    if (wrapped.targets.length)
      mergeRetrieve(retrieve, { cdn: wrapped.targets });

    return wrapped.content;
  }

  function mergePartialContexts(viewContent, inheritedContexts) {
    const merged = {};

    (inheritedContexts || [""]).forEach(function (contextPath) {
      const partialContexts = parseTemplate.getPartialContexts(
        viewContent || "",
        contextPath
      );

      Object.keys(partialContexts).forEach(function (partialName) {
        if (!merged[partialName]) merged[partialName] = [];

        partialContexts[partialName].forEach(function (path) {
          if (merged[partialName].indexOf(path) === -1) {
            merged[partialName].push(path);
          }
        });
      });
    });

    return merged;
  }

  // fetchList recurses through nested partials, one lookup at a time
  await fetchList(partials);
  await fetchList(includedInline);

  return { allPartials, retrieve };

  async function fetchList(partials) {
    for (const partial of Object.keys(partials || {})) {
      const inheritedContexts =
        contextMap[partial] && contextMap[partial].length
          ? contextMap[partial]
          : [""];

      // Don't fetch a partial if we've got it already.
      // Partials which returned nothing are set as
      // empty strings to prevent any infinities.
      if (allPartials[partial] !== null && allPartials[partial] !== undefined)
        continue;

      // If the partial's name starts with a slash,
      // it is a path to an entry.
      if (partial.charAt(0) === "/") {
        // A failed read is the same as no entry
        const entry = await Entry.getByPath(blogID, partial).catch(
          function () {}
        );

        // empty string and not undefined to
        // prevent infinite fetches
        allPartials[partial] = "";

        if (!entry || !entry.html) continue;

        // Only allow access to entries which exist and are public
        if (!entry.deleted && !entry.draft && !entry.scheduled) {
          allPartials[partial] = entry.html;
        }

        continue;
      }

      // If the partial's name doesn't start with a slash,
      // it is the name of a tempalte view. A failed read is the same
      // as no view, and a README is never a partial (util/isReadme).
      const view = await getView(templateID, partial).catch(function () {});

      // Checked on the view found, since {{> readme}} can be readme.html
      if (!view || isReadme(view.name)) {
        allPartials[partial] = "";
        continue;
      }

      allPartials[partial] = renderSource(view);

      inheritedContexts.forEach(function (contextPath) {
        if (!contextPath) {
          mergeRetrieve(retrieve, view.retrieve || {});
        } else {
          mergeRetrieve(
            retrieve,
            parseRetrieveInContext(view.content || "", contextPath)
          );
          // The contextual parse only sees the partial's visible
          // content. Its stored retrieve can also carry dependencies
          // that aren't context-bound - an explicit retrieve.latest_entry
          // for a local, includeDraft/filters, cdn targets. Those still
          // apply wherever the partial is embedded.
          mergeStoredDependencies(retrieve, view.retrieve);
        }
      });

      const nestedPartials = mergePartialContexts(
        view.content,
        inheritedContexts
      );

      Object.keys(nestedPartials).forEach(function (nestedPartial) {
        nestedPartials[nestedPartial].forEach(function (nestedContextPath) {
          addContext(nestedPartial, nestedContextPath);
        });
      });

      await fetchList(view.partials);
    }
  }
};
