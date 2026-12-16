const chars = "abcdefghijklmnopqrstuvwxyz".split("");

function randomChars(len) {
  let res = "";

  while (res.length < len)
    res += chars[Math.floor(Math.random() * chars.length)];

  return res;
}

module.exports = randomChars;
