const CodeMirror = require("codemirror");
const initRowMenu = require("../../../js/row-menu.js");

require("codemirror/addon/selection/active-line.js");
require("codemirror/addon/edit/matchbrackets.js");
require("codemirror/mode/css/css.js");
require("codemirror/mode/htmlmixed/htmlmixed.js");
require("codemirror/mode/javascript/javascript.js");
require("codemirror/mode/xml/xml.js");
require("./codemirror-handlebars.js");

function initializeSourceEditor() {
  if (typeof window === "undefined" || !window.document || !CodeMirror) return;

  const sourceElement = document.getElementById("source");
  if (!sourceElement) return;

  const saveButton = document.getElementById("save");
  const form = document.querySelector("form.save");
  if (!form || !saveButton) return;

  sourceElement.style.display = "none";

  const baseMode = sourceElement.getAttribute("data-mode") || "htmlmixed";

  // A README is plain text: no Mustache highlighting
  const mode =
    baseMode === "text/plain"
      ? baseMode
      : { name: "handlebars", base: baseMode };

  const editor = CodeMirror.fromTextArea(sourceElement, {
    mode: mode,
    lineNumbers: true,
    screenReaderLabel: "Source code",
    lineWrapping: true,
    smartIndent: false,
    styleActiveLine: true,
    matchBrackets: true,
    theme: "default",
    extraKeys: {
      "Cmd-S": doSave,
      "Ctrl-S": doSave,
    },
    indentUnit: 2, // tab = 2 spaces
    tabSize: 2, // render tabs as 2 spaces
    indentWithTabs: false, // insert spaces, not tab chars
  });

  editor.on("change", function () {
    setButtonState({
      text: "Save changes",
      value: "Save",
      disabled: false,
      working: false,
      disabledClass: false,
    });
  });

  function setButtonState(options) {
    const text = options.text;
    const value = options.value;
    const disabled = options.disabled;
    const working = options.working;
    const disabledClass = options.disabledClass;

    if (typeof text === "string") saveButton.textContent = text;
    if (typeof value === "string") saveButton.value = value;
    if (typeof disabled === "boolean") saveButton.disabled = disabled;

    saveButton.classList.toggle("working", !!working);
    saveButton.classList.toggle("disabled", !!disabledClass);
  }

  function showError(msg) {
    const el = document.querySelector(".error");
    if (!el) return;
    el.textContent = msg || "An error occurred";
    el.style.display = "block";
    el.style.opacity = "1";
  }

  function hideError() {
    const el = document.querySelector(".error");
    if (!el) return;
    el.style.display = "none";
  }

  function fadeOutSuccessAfter(ms) {
    const el = document.querySelector(".success");
    if (!el) return;
    // If your CSS has a transition on opacity, this will animate; otherwise it’s an instant hide.
    setTimeout(function () {
      el.style.opacity = "0";
      // Remove from flow after a short delay to allow any transition to run
      setTimeout(function () {
        el.style.display = "none";
        el.style.opacity = "";
      }, 300);
    }, ms);
  }

  function serializeForm(formEl) {
    return new URLSearchParams(new FormData(formEl)).toString();
  }

  // Gzip the body when the browser can, so a large file uploads in a fraction
  // of the time. The server inflates it with the same size limit as an
  // uncompressed body. Anything that goes wrong falls back to the plain body.
  async function compress(text) {
    if (typeof CompressionStream !== "function") return null;
    // Small bodies upload quickly anyway
    if (text.length < 4096) return null;

    try {
      const stream = new Blob([text])
        .stream()
        .pipeThrough(new CompressionStream("gzip"));
      return await new Response(stream).blob();
    } catch (err) {
      return null;
    }
  }

  async function handleSave(event) {
    if (event && typeof event.preventDefault === "function")
      event.preventDefault();

    if (saveButton.classList.contains("disabled")) return false;

    setButtonState({
      text: "Saving changes",
      value: "Saving",
      disabled: true,
      working: true,
      disabledClass: true,
    });

    // Mirror editor content into the hidden input
    const contentInput = form.querySelector('input[name="content"]');
    if (contentInput) contentInput.value = editor.getValue();

    hideError();

    try {
      const text = serializeForm(form);
      const compressed = await compress(text);
      const headers = {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      };
      if (compressed) headers["Content-Encoding"] = "gzip";
      const res = await fetch(form.getAttribute("action"), {
        method: "POST",
        headers,
        body: compressed || text,
        credentials: "same-origin",
      });

      // Support the fork header behavior
      const forked = res.headers.get("X-Template-Forked") === "1";
      if (forked) {
        window.location.reload();
        return false;
      }

      if (!res.ok) {
        const text = await res.text();
        setButtonState({
          text: "Save changes",
          value: "Save",
          disabled: false,
          working: false,
          disabledClass: false,
        });
        showError(text);
        return false;
      }

      setButtonState({
        text: "Saved",
        value: "Saved!",
        disabled: true,
        working: false,
        disabledClass: true,
      });

      hideError();
      fadeOutSuccessAfter(3000);
    } catch (err) {
      setButtonState({
        text: "Save changes",
        value: "Save",
        disabled: false,
        working: false,
        disabledClass: false,
      });
      showError(String(err && err.message ? err.message : err));
    }

    return false;
  }

  form.addEventListener("submit", handleSave);

  function doSave(cm) {
    handleSave();
  }
}

function initializeSourceSidebarMenu() {
  if (typeof window === "undefined" || !window.document) return;

  const list = document.getElementById("source-file-list");
  const menu = document.getElementById("source-file-action-menu");

  if (!list || !menu) return;

  const cleanBase = function (dataset) {
    let baseUrl = dataset.baseurl || "";
    if (baseUrl) baseUrl = baseUrl.replace(/\/+$/, "");
    return baseUrl;
  };

  initRowMenu({
    container: list,
    menuElement: menu,
    rowSelector: ".template-row",
    triggerSelector: ".row-action-menu__trigger",
    initialFocusKey: "edit",
    linkMap: {
      edit: function (dataset) {
        const baseUrl = cleanBase(dataset);
        return baseUrl ? baseUrl + "/edit" : null;
      },
      config: function (dataset) {
        const baseUrl = cleanBase(dataset);
        const disabled = dataset.disableConfig === "true";
        return {
          href: baseUrl ? baseUrl + "/configure" : null,
          disabled: disabled || !baseUrl,
        };
      },
      rename: function (dataset) {
        const baseUrl = cleanBase(dataset);
        const disabled = dataset.disableRename === "true";
        return {
          href: baseUrl ? baseUrl + "/rename" : null,
          disabled: disabled || !baseUrl,
        };
      },
      delete: function (dataset) {
        const baseUrl = cleanBase(dataset);
        const disabled = dataset.disableDelete === "true";
        return {
          href: baseUrl ? baseUrl + "/delete" : null,
          disabled: disabled || !baseUrl,
        };
      },
    },
  });
}

document.addEventListener("DOMContentLoaded", function () {
  initializeSourceEditor();
  initializeSourceSidebarMenu();
});
