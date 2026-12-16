const client = require("../client");
const ensure = require("../../helper/ensure");
const key = require("./key");
const serial = require("./serial");
const applyImageExif = require("./util/imageExif").apply;
const applyConverters = require("./util/converters").apply;
const normalized = require("./util/normalized");

// Resolves to the blog, or undefined when there is none
module.exports = async function get(by) {
  ensure(by, "object");

  let blogID;

  if (by.id) {
    ensure(by.id, "string");
    blogID = by.id;
  } else if (by.domain) {
    ensure(by.domain, "string");
    blogID = await client.get(key.domain(by.domain));
  } else if (by.handle) {
    ensure(by.handle, "string");
    blogID = await client.get(key.handle(by.handle));
  } else {
    console.log(by);
    throw "Please specify a by property";
  }

  if (!blogID) return;

  let blog = await client.hGetAll(key.info(blogID));

  if (!blog || !Object.keys(blog).length) return;

  blog = serial.de(blog);
  applyImageExif(blog);
  applyConverters(blog);
  normalized.add(blog);

  return blog;
};
