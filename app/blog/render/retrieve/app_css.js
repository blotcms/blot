const loadPlugin = require("../../lib/loadPlugin");
const asRetriever = require("../../lib/asRetriever");
const renderPluginAssets = require("./helpers/renderPluginAssets");
const templatePlugins = require("./helpers/templatePlugins");

module.exports = asRetriever(async function (req, res) {
  const source = await loadPlugin(
    "css",
    templatePlugins(req.blog, req.template)
  );
  return renderPluginAssets(source, req, res);
});
