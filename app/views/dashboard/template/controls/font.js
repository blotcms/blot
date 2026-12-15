const ajax = require("../js/ajax.js");
const withAjax = ajax.withAjax;
const handleAjaxSaveResponse = ajax.handleAjaxSaveResponse;
const createDebouncedSave = require("../js/debounced-save");
const getFontPicker = require("./font-picker");

// The template editor's save: posts the new value of the font (its id or
// its size) and tells the editor the template changed
const save = (form, name, value) => {
  const body = new URLSearchParams();
  body.append(name, value);

  const csrfInput = form.querySelector('input[name="_csrf"]');
  if (csrfInput) body.append(csrfInput.name, csrfInput.value);

  form.dispatchEvent(
    new CustomEvent("template-local-changed", {
      bubbles: true,
      detail: { group: "fonts" },
    })
  );

  return fetch(withAjax(window.location.href), {
    method: "post",
    body,
    keepalive: true,
  }).then(handleAjaxSaveResponse);
};

// Sets up the font controls (controls/font.html) inside root. onChange(form,
// name, value) is called with each new value: the template editor saves it
// (save, above), the brochure's template pages (js/template-customise.js)
// reload their preview. picker is the list of fonts they open, the editor's
// by default.
function init(root, onChange, picker) {
  picker = picker || getFontPicker();

  Array.from(root.querySelectorAll("[data-font-picker-form]")).forEach(
    (form) => {
      const trigger = form.querySelector("[data-font-picker-trigger]");
      const label = form.querySelector("[data-font-picker-label]");
      const valueInput = form.querySelector("[data-font-picker-value]");

      if (!trigger || !label || !valueInput) return;

      trigger.setAttribute("aria-expanded", "false");

      const openPicker = (viaKeyboard) => {
        picker.cancelHide();
        trigger.setAttribute("aria-expanded", "true");
        picker.show({
          anchor: trigger,
          currentValue: valueInput.value,
          onSelect(option) {
            const html = option.html || "Select a font";
            valueInput.value = option.id || "";
            label.innerHTML = html;
            onChange(form, valueInput.name, valueInput.value);
          },
          onHide() {
            trigger.setAttribute("aria-expanded", "false");
          },
        });
        if (viaKeyboard) picker.focusFirst();
      };

      const scheduleHide = () => picker.scheduleHide();

      trigger.addEventListener("click", (event) => {
        event.preventDefault();
        if (trigger.getAttribute("aria-expanded") === "true") {
          picker.hide();
          return;
        }
        openPicker();
      });

      trigger.addEventListener("keydown", (event) => {
        const activationKeys = ["Enter", " ", "Spacebar"];
        if (!activationKeys.includes(event.key)) return;
        event.preventDefault();
        if (trigger.getAttribute("aria-expanded") === "true") {
          picker.hide();
          return;
        }
        openPicker(true);
      });

      trigger.addEventListener("blur", (event) => {
        const next = event.relatedTarget;
        const pickerElement = picker.element;
        if (
          next &&
          (trigger.contains(next) ||
            (pickerElement && pickerElement.contains(next)))
        ) {
          return;
        }
        scheduleHide();
      });

      form.querySelectorAll('input[type="number"]').forEach((input) => {
        const scheduleSave = createDebouncedSave(form, (value) =>
          onChange(form, input.name, value)
        );
        input.addEventListener("change", () => scheduleSave(input.value));
      });
    }
  );
}

module.exports = { init, save };
