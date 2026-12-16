const chars = "abcdefghijklmnopqrstuvwxyz".split("");

module.exports = function randomString(len) {
  if (len === undefined) len = 16;
  let res = "";
  while (res.length < len)
    res += chars[Math.floor(Math.random() * chars.length)];
  return res;
};
