// Uploads the files chosen in a form a piece at a time: each piece is one
// request, which the dashboard can parse, and becomes one part of a multipart
// upload in the bucket (app/export/imports.js, through
// app/dashboard/site/import/helper/uploads_router.js).
//
//   <form data-chunked-upload data-part-size="16777216"
//         data-upload-url="/sites/x/import/instagram/uploads"  (optional)
//         data-extensions=".zip" data-max-files="20" data-max-size="5368709120">
//
// Without data-upload-url the form's action is the upload API, and once the
// one file is uploaded the page goes where the API says. With it, the form is
// posted to its action when every file is uploaded, with the file input
// left out and each upload's ID as an "uploadID" field.
(function () {
  const form = document.querySelector("[data-chunked-upload]");
  if (!form || !window.fetch || !window.FormData) return;

  const input = form.querySelector("input[type=file]");
  const csrf = form.querySelector("input[name=_csrf]").value;
  const partSize = parseInt(form.getAttribute("data-part-size"), 10);
  const uploadURL =
    form.getAttribute("data-upload-url") || form.getAttribute("action");
  const posts = form.hasAttribute("data-upload-url");
  const extensions = (form.getAttribute("data-extensions") || "")
    .toLowerCase()
    .split(",")
    .filter(Boolean);
  const maxFiles =
    parseInt(form.getAttribute("data-max-files"), 10) || Infinity;
  const maxSize = parseInt(form.getAttribute("data-max-size"), 10) || Infinity;
  const progress = form.querySelector("[data-upload-progress]");
  const bar = form.querySelector("[data-upload-bar]");
  const label = form.querySelector("[data-upload-label]");
  const submit = form.querySelector("[data-upload-submit]");

  function post(url, data) {
    const body = new FormData();
    body.append("_csrf", csrf);
    for (const name in data) body.append(name, data[name]);

    return fetch(url, {
      method: "POST",
      body: body,
      credentials: "same-origin",
    }).then(function (res) {
      return res.json().then(function (json) {
        if (!res.ok) throw new Error(json.error || "Upload failed");
        return json;
      });
    });
  }

  // Each piece is tried a few times before the upload gives up
  function sendPart(url, blob, attempt) {
    return post(url, { piece: blob }).catch(function (err) {
      if (attempt >= 3) throw err;
      return new Promise(function (resolve) {
        setTimeout(resolve, 2000 * attempt);
      }).then(function () {
        return sendPart(url, blob, attempt + 1);
      });
    });
  }

  // Why the files can't be uploaded, before sending any of them
  function problem(files) {
    if (files.length > maxFiles)
      return "Please choose at most " + maxFiles + " files";

    for (let i = 0; i < files.length; i++) {
      const name = files[i].name.toLowerCase();
      if (
        extensions.length &&
        !extensions.some(function (extension) {
          return name.slice(-extension.length) === extension;
        })
      )
        return files[i].name + " isn't a " + extensions.join(" or ") + " file";

      if (files[i].size > maxSize) return files[i].name + " is too large";
    }
  }

  // Uploads one file, calling onPiece(bytes) as each piece lands. Resolves
  // to the finished upload.
  function uploadFile(file, onPiece) {
    return post(uploadURL, { name: file.name, size: file.size }).then(
      function (upload) {
        let n = 0;

        function next() {
          n++;
          if (n > upload.parts)
            return post(uploadURL + "/" + upload.id + "/complete", {});

          const start = (n - 1) * partSize;
          const end = Math.min(start + partSize, file.size);
          const blob = file.slice(start, end);

          return sendPart(
            uploadURL + "/" + upload.id + "/parts/" + n,
            blob,
            1
          ).then(function () {
            onPiece(end - start);
            return next();
          });
        }

        return next();
      }
    );
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();

    const files = Array.prototype.slice.call(input.files || []);
    if (!files.length) return;

    const wrong = problem(files);
    if (wrong) {
      label.textContent = wrong + ".";
      progress.hidden = false;
      return;
    }

    const total = files.reduce(function (sum, file) {
      return sum + file.size;
    }, 0);
    let sent = 0;
    const finished = [];

    submit.disabled = true;
    progress.hidden = false;
    label.textContent = "Uploading…";

    // One file after another, so the unit's connection and memory stay small
    files
      .reduce(function (previous, file, index) {
        return previous.then(function () {
          if (files.length > 1)
            label.textContent =
              "Uploading file " + (index + 1) + " of " + files.length + "…";

          return uploadFile(file, function (bytes) {
            sent += bytes;
            bar.value = Math.round((sent / total) * 100);
          }).then(function (done) {
            finished.push(done);
          });
        });
      }, Promise.resolve())
      .then(function () {
        if (!posts) {
          label.textContent = "Reading the export…";
          window.location = finished[0].url;
          return;
        }

        label.textContent = "Starting the import…";
        input.disabled = true;
        finished.forEach(function (done) {
          const field = document.createElement("input");
          field.type = "hidden";
          field.name = "uploadID";
          field.value = done.id;
          form.appendChild(field);
        });
        form.submit();
      })
      .catch(function (err) {
        submit.disabled = false;
        label.textContent = err.message + ". Please try again.";
      });
  });
})();
