const key = require("./key");
const client = require("../client");
const deserialize = require("./util/deserialize");
const viewModel = require("./viewModel");

module.exports = async function getView(templateID, viewID) {
  const view = await client.hGetAll(key.view(templateID, viewID));

  if (view && Object.keys(view).length) {
    return deserialize(view, viewModel);
  }

  const views = await client.sMembers(key.allViews(templateID));

  // {{> header}} finds header.html before header.css or header.js. The set has
  // no order of its own, so any other choice is by name.
  const matches = views
    .filter((name) => name.slice(0, name.lastIndexOf(".")) === viewID)
    .sort();
  const html = viewID + ".html";
  const match = matches.includes(html) ? html : matches[0];

  if (!match) throw new Error("No view: " + viewID);

  const matchedView = await client.hGetAll(key.view(templateID, match));

  if (!matchedView || !Object.keys(matchedView).length)
    throw new Error("No view: " + viewID);

  return deserialize(matchedView, viewModel);
};
