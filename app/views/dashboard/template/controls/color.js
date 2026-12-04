const Pickr = require("./pickr/es5.min.js");

const ajax = require("../js/ajax.js");
const withAjax = ajax.withAjax;
const handleAjaxSaveResponse = ajax.handleAjaxSaveResponse;

// The template editor's save: tells the editor the template changed and
// posts the form with its new value
const save = (form) => {
  form.dispatchEvent(
    new CustomEvent("template-local-changed", {
      bubbles: true,
      detail: { group: "colors" },
    })
  );
  return fetch(withAjax(window.location.href), {
    method: "post",
    body: new URLSearchParams(new FormData(form)), // for application/x-www-form-urlencoded
  }).then(handleAjaxSaveResponse);
};

// Sets up the color controls (controls/color.html) inside root. onChange(form,
// value) is called with each color saved in the picker: the template editor
// saves it (save, above), the brochure's template pages
// (js/template-customise.js) reload their preview. container is where the
// picker's popup goes, the end of the page by default.
function init(root, onChange, container) {
  Array.from(root.querySelectorAll("form.color-picker")).forEach((form) => {
    // Simple example, see optional options for more configuration.
    const button = form.querySelector(".color-picker-popup");
    const input = form.querySelector("input.value");
    const pickr = Pickr.create({
      el: button,
      container: container || "body",
      theme: "monolith", // or 'monolith', or 'nano'
      default: input.value,
      useAsButton: true,
      position: "bottom-end",
      components: {
        // Main components
        preview: true,
        opacity: true,
        hue: true,

        // Input / output Options
        interaction: {
          // hex: true,
          // rgba: true,
          // hsla: true,
          // hsva: true,
          // cmyk: true,
          input: true,
          // clear: true,
          save: true,
        },
      },
    });

    // Pickr names its button "toggle color picker dialog"; the setting's own
    // label (aria-labelledby) is the name
    button.removeAttribute("aria-label");

    // Choosing a palette writes the new value into the hidden input. Pickr
    // keeps the color it was created with unless told, and saving from that
    // stale picker would put the previous color back.
    form.addEventListener("template-preset-color", (event) => {
      const value = event.detail && event.detail.value;
      if (value) pickr.setColor(value, true);
    });

    pickr
      .on("show", () => form.classList.add("is-open"))
      .on("hide", () => {
        form.classList.remove("is-open");
        // Escape or Save from inside the dialog returns focus to its button
        const app = pickr.getRoot().app;
        if (app.contains(document.activeElement)) button.focus();
      })
      .on("save", (color, instance) => {
        input.value = color.toHEXA().toString();
        onChange(form, input.value);

        // close pickr after save
        instance.hide();
      })
      .on("change", (color, instance) => {
        form.querySelector(".previous").style.background = color.toHEXA();
      });
  });
}

module.exports = { init, save };
