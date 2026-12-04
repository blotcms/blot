const getViewByURL = require("./getViewByURL");

/**
 * Whether the template has a view at exactly this URL: a literal URL such as
 * /archives, not a pattern with parameters or wildcards (e.g. /:slug) that
 * happens to match it.
 *
 * @param {string} templateID - The ID of the template, if the blog has one.
 * @param {string} url - The URL to check.
 * @returns {Promise<boolean>}
 */
module.exports = async function hasExactView(templateID, url) {
  if (!templateID || !url) return false;

  const { viewName, params } = await getViewByURL(templateID, url);

  return !!viewName && (!params || Object.keys(params).length === 0);
};
