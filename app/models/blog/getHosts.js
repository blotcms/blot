const client = require("models/client");
const key = require("./key");
const getAllIDs = require("./getAllIDs");

const HOST = require("config").host;

// Resolves to a list of [host, blogID] pairs
module.exports = async function getHosts() {
  const ids = await getAllIDs();

  const res = await Promise.all(
    ids.map(function (id) {
      return client.hmGet(key.info(id), ["domain", "handle"]);
    })
  );

  const hosts = [];

  res.forEach(function (keys, i) {
    if (keys && keys[0]) hosts.push([keys[0], ids[i]]);
    if (keys && keys[1]) hosts.push([keys[1] + "." + HOST, ids[i]]);
  });

  return hosts;
};
