const Mustache = require("mustache");
const type = require("../../helper/type");
const client = require("../client");
const key = require("./key");
const urlNormalizer = require("../../helper/urlNormalizer");
const ensure = require("../../helper/ensure");
const extend = require("../../helper/extend");
const viewModel = require("./viewModel");
const getView = require("./getView");
const serialize = require("./util/serialize");
const getMetadata = require("./getMetadata");
const setMetadata = require("./setMetadata");
const parseTemplate = require("./parseTemplate");
const ERROR = require("../../blog/render/error");
const updateCdnManifest = require("./util/updateCdnManifest");
const cacheID = require("./util/cacheID");
const serializeRedisHashValues = require("../redisHashSerializer");
const clfdate = require("../../helper/clfdate");
const applyUserRetrieveOptions = require("./util/applyUserRetrieveOptions");
const isReadme = require("./util/isReadme");
const { viewPatterns } = require("./viewURLPatterns");
const MAX_VIEW_PAYLOAD_SIZE = 2 * 1024 * 1024;

// options.source is the fingerprint of the folder file the view was read
// from (readFromFolder), stored so a later build can skip the file while it is
// unchanged. Any other save of a view clears it, so the next build reads the
// file again. options.skipManifest leaves the template's CDN manifest for the
// caller to update once it has saved every view (readFromFolder).
module.exports = async function setView(templateID, updates, options = {}) {
  ensure(templateID, "string").and(updates, "object");

  const source = options.source;

  if (updates.partials !== undefined && type(updates.partials) !== "object") {
    updates.partials = {};
    console.log(templateID, updates, "Partials are wrong type");
  }

  const name = updates.name;

  if (!name || !type(name, "string")) {
    throw new Error("The view's name is invalid");
  }

  // Validate that the name doesn't start with '.' or contain a slash
  if (name.startsWith(".")) {
    throw new Error("View names cannot start with '.'");
  }

  // We don't support subdirectories in templates at the moment
  if (name.includes("/") || name.includes("\\")) {
    throw new Error("View names cannot contain slashes");
  }

  // A README is stored as written, with no URL, and is never parsed as
  // Mustache (util/isReadme). Saving one also clears any URL it was given
  // before READMEs stopped being pages.
  const readme = isReadme(name);

  if (readme) updates.url = [];

  const serializedUpdates = JSON.stringify(updates);
  const payloadSize = Buffer.byteLength(serializedUpdates);

  if (payloadSize > MAX_VIEW_PAYLOAD_SIZE) {
    throw new Error("View payload exceeds maximum size of 2 MB");
  }

  if (updates.content !== undefined && !readme) {
    Mustache.render(updates.content, {});
  }

  const allViews = key.allViews(templateID);
  const viewKey = key.view(templateID, name);

  const metadata = await getMetadata(templateID);

  if (!metadata) throw new Error("There is no template called " + templateID);

  await client.sAdd(allViews, name);

  // Look up previous state of view if applicable
  let view;

  try {
    view = await getView(templateID, name);
  } catch (err) {
    // a view that doesn't exist yet is created below
  }

  view = view || {};
  let redisWriteChain = Promise.resolve();

  const enqueueRedisWrite = (writeFn) => {
    redisWriteChain = redisWriteChain.then(() =>
      Promise.resolve().then(writeFn)
    );
  };

  // Normalize legacy views' urlPatterns for short-circuit comparison
  // This ensures legacy views with only view.url can properly short-circuit
  if (!view.urlPatterns && view.url) {
    view.urlPatterns = viewPatterns(view);
  }

  let changes;

  // Handle `url` logic
  let shouldRemoveUrl = false;
  let shouldRemoveUrlPatterns = false;

  if (updates.url !== undefined) {
    if (type(updates.url, "array")) {
      if (updates.url.length === 0) {
        delete updates.url;
        delete updates.urlPatterns;
        shouldRemoveUrl = true;
        shouldRemoveUrlPatterns = true;
      } else {
        // If `url` is an array, use the first item as `url` and the array as `urlPatterns`
        const normalizedUrls = updates.url.map(urlNormalizer);
        updates.url = normalizedUrls[0];
        updates.urlPatterns = normalizedUrls;
      }
    } else if (type(updates.url, "string")) {
      // If `url` is a string, normalize it and use `[url]` as `urlPatterns`
      updates.url = urlNormalizer(updates.url);
      updates.urlPatterns = [updates.url];
    } else {
      throw new Error("The provided `url` must be a string or an array");
    }

    // Only update Redis if url is still defined (not deleted due to empty array)
    if (updates.url !== undefined) {
      enqueueRedisWrite(() =>
        client.set(key.url(templateID, updates.url), name)
      );

      if (updates.url !== view.url) {
        enqueueRedisWrite(() => client.del(key.url(templateID, view.url)));
      }
    } else {
      // If url was deleted (empty array), remove the old URL mapping
      if (view.url) {
        enqueueRedisWrite(() => client.del(key.url(templateID, view.url)));
      }
    }
  }

  await redisWriteChain;

  // SHORT-CIRCUIT: Check if content and other critical fields are unchanged
  // This avoids expensive operations (parsing, dependency detection, Redis writes, CDN updates)
  const contentUnchanged =
    updates.content === undefined || updates.content === view.content;
  let urlUnchanged;
  if (shouldRemoveUrl) {
    // If we're removing url, check if view currently has one
    urlUnchanged = !view.url;
  } else {
    urlUnchanged = !updates.url || updates.url === view.url;
  }
  let urlPatternsUnchanged;
  if (shouldRemoveUrlPatterns) {
    // If we're removing urlPatterns, check if view currently has one
    urlPatternsUnchanged = !view.urlPatterns;
  } else {
    urlPatternsUnchanged =
      !updates.urlPatterns ||
      JSON.stringify(updates.urlPatterns) === JSON.stringify(view.urlPatterns);
  }
  const localsUnchanged =
    !updates.locals ||
    JSON.stringify(updates.locals || {}) === JSON.stringify(view.locals || {});
  let partialsUnchanged = true; // Default to true
  if (updates.partials !== undefined) {
    // If partials are provided, we need to compare the final merged result
    // Since partials are merged with parsed partials from content, we need
    // to compute the expected final partials for comparison
    if (contentUnchanged && view.content) {
      // Content unchanged, so parse it to get the same parseResult.partials
      // that would be merged with updates.partials
      const parseResultForComparison = readme
        ? {}
        : parseTemplate(view.content);
      const expectedPartials = {};
      // Start with updates.partials (normalized to object)
      if (type(updates.partials, "object")) {
        extend(expectedPartials).and(updates.partials);
      }
      // Merge with parsed partials (same as what happens in line 185)
      if (
        type(
          parseResultForComparison && parseResultForComparison.partials,
          "object"
        )
      ) {
        extend(expectedPartials).and(parseResultForComparison.partials);
      }
      partialsUnchanged =
        JSON.stringify(expectedPartials) ===
        JSON.stringify(view.partials || {});
    } else {
      // Content changed, so we can't short-circuit anyway - partials will be recomputed
      partialsUnchanged = false;
    }
  }
  const retrieveUnchanged =
    !updates.retrieve ||
    JSON.stringify(updates.retrieve || {}) ===
      JSON.stringify(view.retrieve || {});

  if (
    contentUnchanged &&
    urlUnchanged &&
    urlPatternsUnchanged &&
    localsUnchanged &&
    partialsUnchanged &&
    retrieveUnchanged
  ) {
    // Nothing has changed, skip all expensive operations
    console.log(
      clfdate(),
      templateID.slice(0, 12),
      "setView: short-circuit",
      name
    );
    if (source) await client.hSet(key.viewSources(templateID), name, source);
    return;
  } else {
    console.log(
      clfdate(),
      templateID.slice(0, 12),
      "setView: proceeding",
      name,
      "contentUnchanged=" + contentUnchanged,
      "urlUnchanged=" + urlUnchanged,
      "urlPatternsUnchanged=" + urlPatternsUnchanged,
      "localsUnchanged=" + localsUnchanged,
      "partialsUnchanged=" + partialsUnchanged,
      "retrieveUnchanged=" + retrieveUnchanged
    );
  }

  console.log(clfdate(), templateID.slice(0, 12), "setView:", name);

  const existingRetrieve = view.retrieve || {};

  for (const i in updates) {
    if (updates[i] !== view[i]) changes = true;
    view[i] = updates[i];
  }

  // Explicitly remove url and urlPatterns if they were deleted (empty array case)
  if (shouldRemoveUrl) {
    delete view.url;
    changes = true;
  }
  if (shouldRemoveUrlPatterns) {
    delete view.urlPatterns;
    changes = true;
  }

  ensure(view, viewModel);

  if (updates.urlPatterns) {
    // Store `urlPatterns` in Redis
    const urlPatternsKey = key.urlPatterns(templateID);
    enqueueRedisWrite(() =>
      client.hSet(urlPatternsKey, name, JSON.stringify(updates.urlPatterns))
    );
  } else if (shouldRemoveUrlPatterns) {
    // Delete urlPatterns from Redis if it was removed
    const urlPatternsKey = key.urlPatterns(templateID);
    enqueueRedisWrite(() => client.hDel(urlPatternsKey, name));
  }

  await redisWriteChain;

  view.locals = view.locals || {};
  view.retrieve = view.retrieve || {};
  view.partials = view.partials || {};

  const parseResult = readme
    ? { partials: {}, retrieve: {} }
    : parseTemplate(view.content);

  // TO DO REMOVE THIS
  if (type(view.partials, "array")) {
    const _partials = {};

    for (let p = 0; p < view.partials.length; p++)
      _partials[view.partials[p]] = null;

    view.partials = _partials;
  }

  // Drop file-backed partial markers this save no longer references -
  // neither parsed from the current content nor explicitly passed in
  // updates.partials - so a "{{> /old.txt}}" edited out of the view
  // doesn't linger in the persisted map forever. Markers the caller
  // still declares are kept: they may back a file referenced only
  // inside an inline partial's body, which parseTemplate can't see.
  for (const storedPartial in view.partials) {
    if (
      storedPartial.charAt(0) === "/" &&
      !view.partials[storedPartial] &&
      !(parseResult.partials && storedPartial in parseResult.partials) &&
      !(
        updates.partials &&
        type(updates.partials, "object") &&
        storedPartial in updates.partials
      )
    )
      delete view.partials[storedPartial];
  }

  extend(view.partials).and(parseResult.partials);

  if (!readme)
    await detectInfinitePartialDependency(templateID, view, parseResult);

  // Parser output is the source of truth for retrieve locals.
  // Keep user-provided retrieve options (includeDraft, filters)
  // from the update or the previously stored view.
  view.retrieve = applyUserRetrieveOptions(
    parseResult.retrieve || {},
    updates.retrieve,
    existingRetrieve
  );

  view = serializeRedisHashValues(serialize(view, viewModel));

  // Delete url and urlPatterns from Redis hash if they were removed
  const multi = client.multi();
  multi.hSet(viewKey, view);

  if (shouldRemoveUrl) {
    multi.hDel(viewKey, "url");
  }
  if (shouldRemoveUrlPatterns) {
    multi.hDel(viewKey, "urlPatterns");
  }
  if (changes) {
    multi.hSet(key.metadata(templateID), "cacheID", cacheID.create());
  }
  if (source) multi.hSet(key.viewSources(templateID), name, source);
  else multi.hDel(key.viewSources(templateID), name);

  await multi.exec();

  if (changes) {
    await cacheID.bumpBlogIfInstalled(metadata.owner, templateID);
    if (!options.skipManifest) await updateCdnManifest(templateID);
  }

  // Clear this view from template metadata.errors when saving
  // via the dashboard so fixing a view clears its error state.
  if (metadata.errors && metadata.errors[name]) {
    delete metadata.errors[name];
    await setMetadata(
      templateID,
      { errors: metadata.errors },
      { skipManifest: options.skipManifest }
    );
  }
};

async function detectInfinitePartialDependency(templateID, view, parseResult) {
  const viewName = view && view.name;
  let viewAlias = null;
  if (type(viewName, "string") && viewName.indexOf(".") > -1) {
    viewAlias = viewName.slice(0, viewName.lastIndexOf("."));
  }

  const stack = [];
  const cache = {};
  const visited = {};

  const rootInlinePartials = {};
  if (type(view && view.partials, "object")) {
    extend(rootInlinePartials).and(view.partials);
  }
  if (type(parseResult && parseResult.partials, "object")) {
    extend(rootInlinePartials).and(parseResult.partials);
  }

  await traverse(viewName, rootInlinePartials);

  async function traverse(name, contextInlinePartials) {
    if (!type(name, "string")) return;

    if (stack.indexOf(name) > -1) {
      throw ERROR.INFINITE();
    }

    stack.push(name);

    let node;

    try {
      node = await resolveNode(name, contextInlinePartials);
    } catch (err) {
      stack.pop();
      throw err;
    }

    if (node && node.cacheable && visited[name]) {
      stack.pop();
      return;
    }

    if (!node) {
      stack.pop();
      return;
    }

    const deps = node.deps || [];
    const childContext = {};
    if (type(contextInlinePartials, "object"))
      extend(childContext).and(contextInlinePartials);
    if (type(node.inlinePartials, "object"))
      extend(childContext).and(node.inlinePartials);
    if (type(rootInlinePartials, "object"))
      extend(childContext).and(rootInlinePartials);

    try {
      for (const dep of deps) {
        await traverse(dep, childContext);
      }
    } catch (err) {
      stack.pop();
      throw err;
    }

    stack.pop();
    if (node.cacheable) visited[name] = true;
  }

  async function resolveNode(name, contextInlinePartials) {
    if (
      contextInlinePartials &&
      Object.prototype.hasOwnProperty.call(contextInlinePartials, name) &&
      contextInlinePartials[name] !== null &&
      contextInlinePartials[name] !== undefined
    ) {
      return buildFromInline(contextInlinePartials[name]);
    }

    if (
      rootInlinePartials &&
      Object.prototype.hasOwnProperty.call(rootInlinePartials, name) &&
      rootInlinePartials[name] !== null &&
      rootInlinePartials[name] !== undefined
    ) {
      return buildFromInline(rootInlinePartials[name]);
    }

    if (cache[name]) return cache[name];

    if (isRootName(name)) {
      cache[name] = buildFromView(view, parseResult);
      return cache[name];
    }

    if (name.charAt(0) === "/") {
      cache[name] = { deps: [], inlinePartials: {}, cacheable: true };
      return cache[name];
    }

    let fetchedView;

    try {
      fetchedView = await getView(templateID, name);
    } catch (err) {
      if (!err.message || err.message.indexOf("No view:") !== 0) {
        throw err;
      }
    }

    // A README renders as an empty partial (getPartials), so it has no
    // dependencies, whatever tags it mentions
    if (!fetchedView || isReadme(fetchedView.name)) {
      cache[name] = { deps: [], inlinePartials: {}, cacheable: true };
      return cache[name];
    }

    cache[name] = buildFromFetchedView(fetchedView);
    return cache[name];
  }

  function isRootName(name) {
    return name === viewName || (viewAlias && name === viewAlias);
  }

  function buildFromView(view, parseResult) {
    const inlinePartials = {};

    if (type(view && view.partials, "object")) {
      extend(inlinePartials).and(view.partials);
    }

    if (type(parseResult && parseResult.partials, "object")) {
      extend(inlinePartials).and(parseResult.partials);
    }

    return {
      deps: Object.keys(inlinePartials),
      inlinePartials: inlinePartials,
      cacheable: true,
    };
  }

  function buildFromFetchedView(fetchedView) {
    const inlinePartials = {};

    if (type(fetchedView && fetchedView.partials, "object")) {
      extend(inlinePartials).and(fetchedView.partials);
    }

    const parsed = parseTemplate((fetchedView && fetchedView.content) || "");

    if (type(parsed && parsed.partials, "object")) {
      extend(inlinePartials).and(parsed.partials);
    }

    return {
      deps: Object.keys(inlinePartials),
      inlinePartials: inlinePartials,
      cacheable: true,
    };
  }

  function buildFromInline(partialValue) {
    const inlinePartials = {};
    let content = "";

    if (type(partialValue, "object")) {
      if (type(partialValue.partials, "object")) {
        extend(inlinePartials).and(partialValue.partials);
      }

      if (type(partialValue.content, "string")) {
        content = partialValue.content;
      }
    } else if (type(partialValue, "string")) {
      content = partialValue;
    }

    const parsed = parseTemplate(content || "");

    if (type(parsed && parsed.partials, "object")) {
      extend(inlinePartials).and(parsed.partials);
    }

    return {
      deps: Object.keys(inlinePartials),
      inlinePartials: inlinePartials,
      cacheable: false,
    };
  }
}
