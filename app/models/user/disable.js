const ensure = require("../../helper/ensure");
const setBlog = require("../blog/set");
const set = require("./set");

module.exports = async function disable(user, updates) {
  updates = updates || {};

  ensure(user, "object");
  ensure(updates, "object");

  const blogs = Array.isArray(user.blogs) ? user.blogs.slice() : [];

  updates.isDisabled = true;

  // Keep the persisted account flag unchanged until every blog is updated.
  // If a blog write fails, webhook redelivery can still retry this transition.
  await Promise.all(
    blogs.map(function (blogID) {
      return setBlog(blogID, { isDisabled: true });
    })
  );

  // A closure is warned of its own deletion: one left from an earlier
  // closure (models/user/deletionWarning) goes. Not when an account already
  // closed is disabled again, as a redelivered webhook does, which would
  // warn it a second time. Required here so the warning's email module isn't
  // loaded with models/user.
  if (!user.isDisabled) await require("./deletionWarning").clear(user.uid);

  return await set(user.uid, updates);
};
