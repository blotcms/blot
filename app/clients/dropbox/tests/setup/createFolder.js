const { v4: uuid } = require("uuid");
const retry = require("clients/dropbox/util/retry");
module.exports = function (client, options, callback) {
  if (options.root) {
    return callback();
  }

  const create = retry(Create);

  create(client).then(function ([folder, folderID]) {
    callback(null, folder, folderID);
  }, callback);
};

async function Create(client) {
  const path = "/" + uuid();

  try {
    const { result } = await client.filesCreateFolder({ path: path });
    return [result.path_display, result.id];
  } catch (err) {
    console.log(err);
    throw new Error("Could not set up test folder", { cause: err });
  }
}
