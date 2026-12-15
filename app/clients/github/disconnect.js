// Disconnects a site from GitHub: takes the folder lock from any running
// sync, drops the site's saved state and removes placeholders. It never
// uninstalls the App; people do that on GitHub. Step 1 of #3354.
module.exports = async function disconnect(blogID) {
  throw new Error("Not implemented yet");
};
