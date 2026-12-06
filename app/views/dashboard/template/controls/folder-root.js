const ajax = require("../js/ajax.js");
const folderPicker = require("../../../js/folder-picker.js");
const withAjax = ajax.withAjax;
const handleAjaxSaveResponse = ajax.handleAjaxSaveResponse;

// The template editor's folder picker is the shared control
// (js/folder-picker.js), which saves the folder as soon as it changes
document.querySelectorAll("form.folder-input").forEach(function (form) {
  const root = form.querySelector("[data-folder-picker]");
  const input = form.querySelector('input[type="text"]');

  if (!root) return;

  const picker = folderPicker.init(root, {
    onChange: function () {
      const body = new URLSearchParams();

      body.append(input.name, input.value);
      body.append("_csrf", form.querySelector('input[name="_csrf"]').value);

      return fetch(withAjax(window.location.href), {
        method: "post",
        body,
      }).then(function (response) {
        if (response.status === 400) {
          return response
            .json()
            .catch(function () {
              return {};
            })
            .then(function (result) {
              picker.show(result.error || "This folder can't be used");
              return false;
            });
        }

        handleAjaxSaveResponse(response);
      });
    },
  });
});
