const post = require("./post");

module.exports = {
  add: post.add,
  setShowText: post.setShowText,
  setShowTitle: post.setShowTitle,
  setText: post.setText,
  setTitle: post.setTitle,
  merge: post.merge,
  addScreenshot: post.addScreenshot,
  scoreBelow: post.scoreBelow,
  get: post.get,
  has: post.has,
  remove: post.remove,
  removeBlog: post.removeBlog,
  list: require("./list"),
  recent: require("./list").recent,
  cards: require("./list").cards,
  photos: require("./photos"),
  profile: require("./profile"),
  postID: require("./postID"),
  token: require("./token"),
  key: require("./key"),
};
