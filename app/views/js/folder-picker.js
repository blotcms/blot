// The folder picker: a text field with suggestions from the site's folder,
// shared by the template editor and the importers. Without JavaScript the
// field is a plain text input and the datalist holds the first level, which
// the server rendered.
//
// Markup (dashboard/partials/folder-picker.html):
//   <div data-folder-picker data-folders-url="/sites/x/folders">
//     <input type="text" list="…"> <datalist id="…"></datalist>
//     <p data-folder-picker-status hidden></p>
//   </div>
//
// Typing "/Posts/2" suggests the directories inside "/Posts", fetched one
// level at a time from data-folders-url.

var MISSING = "This folder doesn't exist";

// root is the element with data-folder-picker. options.onChange, if given,
// runs when the person finishes editing the field (the template editor saves
// the value there); it may return a promise, and false from it skips the
// check that the folder exists.
function init(root, options) {
  var input = root.querySelector('input[type="text"]');
  var list = root.querySelector("datalist");
  var status = root.querySelector("[data-folder-picker-status]");
  var foldersURL = root.getAttribute("data-folders-url");
  var defaultPath = root.getAttribute("data-default-path") || "/";
  // The importers say "This folder will be created" instead
  var missing = root.getAttribute("data-missing-message") || MISSING;
  var levels = {};

  if (!input || !list || !foldersURL) return null;

  // invalid is false for a note that isn't an error ("will be created")
  function show(message, invalid) {
    if (status) {
      // A note ("This folder will be created") waits its turn; an error
      // interrupts
      status.setAttribute("role", invalid === false ? "status" : "alert");
      status.textContent = message || "";
      status.hidden = !message;
    }
    if (message && invalid !== false)
      input.setAttribute("aria-invalid", "true");
    else input.removeAttribute("aria-invalid");
  }

  function load(path) {
    if (!levels[path]) {
      levels[path] = fetch(foldersURL + "?path=" + encodeURIComponent(path), {
        headers: { Accept: "application/json" },
        credentials: "same-origin",
      })
        .then(function (response) {
          return response.ok ? response.json() : { error: true };
        })
        .catch(function () {
          return { error: true };
        });
    }
    return levels[path];
  }

  // "/Posts/2" -> "/Posts", "/Po" -> "/", "" -> "/"
  function parentOf(value) {
    var trimmed = value.trim();
    var slash = trimmed.lastIndexOf("/");
    return slash > 0 ? trimmed.slice(0, slash) : "/";
  }

  function suggest() {
    var parent = parentOf(input.value);

    load(parent).then(function (level) {
      if (!level.directories || parentOf(input.value) !== parent) return;

      list.textContent = "";
      level.directories.forEach(function (name) {
        var option = document.createElement("option");
        option.value = (level.path === "/" ? "" : level.path) + "/" + name;
        list.appendChild(option);
      });
    });
  }

  // Say whether the folder exists. An empty field means the default path.
  function check() {
    var path = input.value.trim() || defaultPath;

    delete levels[path];
    return load(path).then(function (level) {
      if (level.error) return;
      if (input.value.trim()) input.value = level.path;
      show(level.exists ? "" : missing, missing === MISSING);
    });
  }

  input.addEventListener("focus", suggest);
  input.addEventListener("input", suggest);

  input.addEventListener("change", function () {
    var done = options && options.onChange ? options.onChange(input) : null;

    Promise.resolve(done)
      .then(function (proceed) {
        if (proceed === false) return;
        return check();
      })
      .catch(function () {});
  });

  return { show: show, check: check };
}

module.exports = { init: init };
