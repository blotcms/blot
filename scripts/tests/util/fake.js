// Docs
// https://fakerjs.dev/api/

const sharp = require("sharp");
const { faker } = require("@faker-js/faker");
const join = require("path").join;

// The specs' fake data. It keeps the names they call from the old faker
// package (fake.random.uuid(), fake.random.word(), fake.lorem.*,
// fake.internet.email()), which @faker-js/faker spells differently.
const fake = {
  seed: (seed) => faker.seed(seed),
  lorem: faker.lorem,
  internet: faker.internet,
  random: {
    uuid: () => faker.string.uuid(),
    word: () => faker.word.sample(),
  },
};

// Ensure we can reproduce fake data
fake.seed(Math.floor(Math.random() * 1000));

fake.pngBuffer = () =>
  sharp({
    create: {
      width: 400,
      height: 400,
      channels: 4,
      background: "#f00",
    },
  })
    .png()
    .toBuffer();

fake.path = function path(ext) {
  const res = [];
  const len = 1 + Math.floor(Math.random() * 10);

  while (res.length < len) {
    res.push(fake.random.word());
  }

  if (ext) res[res.length - 1] += ext;

  // would be nice to remove this
  return "/" + join.apply(this, res);
};

fake.image = function () {
  return sharp({
    create: {
      width: 48,
      height: 48,
      channels: 4,
      background: { r: 255, g: 0, b: 0, alpha: 0.5 },
    },
  })
    .png()
    .toBuffer();
};

fake.file = function (options) {
  options = options || {};

  let res = "";

  res += "# " + (options.title || fake.lorem.word()) + "\n\n";

  res += fake.lorem.paragraphs();

  return res;
};

module.exports = fake;
