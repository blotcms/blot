// A template page's Download example folder (templates/template.html) is
// a link to the ZIP. With a script, a plain click opens the dialog beside
// it instead, which says what's in the folder and how to use it, with the
// download at its foot. A click on the dialog's backdrop closes it, as
// Escape and its x do. Modified clicks still follow the link.

function plainClick(event) {
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

if (typeof HTMLDialogElement === "function") {
  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!target || !target.closest) return;

    const opener = target.closest("[data-template-folder-open]");
    if (opener && plainClick(event)) {
      const wrapper = opener.closest(".template-folder-wrapper");
      const dialog =
        wrapper && wrapper.querySelector(".template-folder-dialog");
      if (!dialog) return;
      event.preventDefault();
      dialog.showModal();
      return;
    }

    // The dialog's backdrop is the dialog itself, outside its box
    if (
      target.classList &&
      target.classList.contains("template-folder-dialog")
    ) {
      const box = target.getBoundingClientRect();
      const outside =
        event.clientX < box.left ||
        event.clientX > box.right ||
        event.clientY < box.top ||
        event.clientY > box.bottom;
      if (outside) target.close();
    }
  });
}
