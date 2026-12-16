const key = require("./key");
const client = require("models/client");
const deserialize = require("./util/deserialize");
const viewModel = require("./viewModel");

module.exports = async function getView(templateID, viewID) {
  let match;

  const view = await client.hGetAll(key.view(templateID, viewID));

  if (view && Object.keys(view).length) {
    return deserialize(view, viewModel);
  }

  const views = await client.sMembers(key.allViews(templateID));

  views.forEach(function (viewname) {
    const name = viewname.slice(0, viewname.lastIndexOf("."));
    if (name === viewID) match = viewname;
  });

  if (!match) throw new Error("No view: " + viewID);

  const matchedView = await client.hGetAll(key.view(templateID, match));

  if (!matchedView || !Object.keys(matchedView).length)
    throw new Error("No view: " + viewID);

  return deserialize(matchedView, viewModel);
};
