// An address read from the page (a data attribute), rebuilt from its parts
// with each part percent-encoded, so it is always an http or https address
// and never, say, a javascript: one. query is an object of parameters to add.
// Used where js/template-modal.js and js/template-customise.js load a script
// or a page from an address the page gives them.
module.exports = function safeURL(value, query) {
  const url = new URL(value, window.location.href);
  const scheme = url.protocol === "http:" ? "http://" : "https://";
  const port = url.port ? ":" + encodeURIComponent(url.port) : "";
  const path = url.pathname.split("/").map(encodeURIComponent).join("/");
  const search = Object.keys(query || {})
    .map(
      (key) => encodeURIComponent(key) + "=" + encodeURIComponent(query[key])
    )
    .join("&");

  return (
    scheme +
    encodeURIComponent(url.hostname) +
    port +
    path +
    (search ? "?" + search : "")
  );
};
