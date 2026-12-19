// Assumes SortableJS is available globally as `Sortable`.
// Replaces jQuery selectors/events with vanilla DOM APIs.

const Sortable = require("../../../js/sortable.js");

(function () {
  const sortableEl = document.querySelector(".sortable");
  const menuEl = document.getElementById("menu");
  const emptyMenuEl = document.getElementById("emptyMenu");
  const addBtn = document.getElementById("add");
  const linkTemplate = document.getElementById("link_");

  function updateEmptyMenuVisibility() {
    if (!menuEl || !emptyMenuEl) return;
    const hasSections = !!menuEl.querySelector("section");
    emptyMenuEl.style.display = hasSections ? "none" : "";
  }

  function renameInputsBySectionIndex() {
    const sortable = document.querySelector(".sortable");
    if (!sortable) return;

    const sections = Array.from(sortable.querySelectorAll("section"));

    sections.forEach((section, index) => {
      const inputs = Array.from(section.querySelectorAll("input"));

      inputs.forEach((input) => {
        const name = input.getAttribute("name");
        if (!name) return;

        const firstDot = name.indexOf(".");
        const lastDot = name.lastIndexOf(".");
        if (firstDot === -1 || lastDot === -1 || lastDot <= firstDot) return;

        const newName =
          name.slice(0, firstDot + 1) + index + name.slice(lastDot);

        input.setAttribute("name", newName);
      });
    });
  }

  // Sortable
  if (sortableEl && typeof Sortable !== "undefined") {
    Sortable.create(sortableEl, {
      handle: ".handle",
      ghostClass: "sortable-ghost",
      onUpdate: () => {
        renameInputsBySectionIndex();
        updateControlNames();
      },
    });
  }

  const announcer = document.getElementById("menu-announcer");

  // Cleared first so the same message is read out again
  function announce(message) {
    if (!announcer) return;
    announcer.textContent = "";
    setTimeout(() => {
      announcer.textContent = message;
    }, 50);
  }

  function rows() {
    return menuEl
      ? Array.from(menuEl.children).filter((el) => el.matches("section"))
      : [];
  }

  function rowLabel(section, position) {
    const input = section.querySelector("input.lab");
    const text = input
      ? input.value
      : section.querySelector(".menuLabel")?.textContent;
    return (text || "").trim() || "link " + (position + 1);
  }

  // Controls name the link they act on: "Move Home up", "Delete Home"
  function updateControlNames() {
    rows().forEach((section, position) => {
      const label = rowLabel(section, position);
      section.querySelectorAll("[data-move]").forEach((button) => {
        button.setAttribute(
          "aria-label",
          "Move " + label + " " + button.dataset.move
        );
      });
      const remove = section.querySelector(".removeLink");
      if (remove) {
        remove.setAttribute(
          "aria-label",
          (remove.classList.contains("page") ? "How to remove " : "Delete ") +
            label
        );
      }
    });
  }

  function moveRow(button) {
    const section = button.closest("section");
    const up = button.dataset.move === "up";
    const list = rows();
    const at = list.indexOf(section);
    const sibling = list[at + (up ? -1 : 1)];
    const label = rowLabel(section, at);

    if (!sibling) {
      announce(label + " is already " + (up ? "first" : "last"));
      return;
    }

    if (up) menuEl.insertBefore(section, sibling);
    else menuEl.insertBefore(sibling, section);

    renameInputsBySectionIndex();
    updateControlNames();
    button.focus();
    announce(
      label +
        " moved to position " +
        (rows().indexOf(section) + 1) +
        " of " +
        rows().length
    );
  }

  function toggleDetails(button) {
    const details =
      button.parentElement?.parentElement?.querySelector(".details");
    if (!details) return;
    const isHidden = getComputedStyle(details).display === "none";
    details.style.display = isHidden ? "" : "none";
    button.setAttribute("aria-expanded", String(isHidden));
  }

  function removeRow(button) {
    const section = button.closest("section");
    const position = rows().indexOf(section);
    const label = rowLabel(section, position);
    const next = section.nextElementSibling || section.previousElementSibling;
    section.remove();
    renameInputsBySectionIndex();
    updateControlNames();
    updateEmptyMenuVisibility();
    (next?.querySelector("input.lab, .removeLink") || addBtn)?.focus();
    announce(label + " deleted");
  }

  if (menuEl) {
    menuEl.addEventListener("click", (e) => {
      const button = e.target.closest("button");
      if (!button || !menuEl.contains(button)) return;

      if (button.dataset.move) moveRow(button);
      else if (button.classList.contains("page")) toggleDetails(button);
      else if (button.classList.contains("removeLink")) removeRow(button);
    });

    // A renamed link renames its controls
    menuEl.addEventListener("input", updateControlNames);
  }

  // Add new link
  if (addBtn && menuEl && linkTemplate) {
    addBtn.addEventListener("click", () => {
      const index = menuEl.querySelectorAll("section").length;
      const linkID = Date.now();

      // Clone template
      const newlink = linkTemplate.cloneNode(true);
      newlink.removeAttribute("style");

      if (emptyMenuEl) emptyMenuEl.style.display = "none";

      // Update id
      newlink.id = (newlink.id || "link_") + linkID;

      // Enable inputs
      newlink.querySelectorAll("input").forEach((input) => {
        input.removeAttribute("disabled");
      });

      // Replace {index} in input names
      newlink.querySelectorAll('input[name*="{index}"]').forEach((input) => {
        input.name = input.name.split("{index}").join(String(index));
      });

      // Replace {id} in input values (only when value contains {id})
      newlink.querySelectorAll('input[value*="{id}"]').forEach((input) => {
        input.value = input.value.split("{id}").join(String(linkID));
      });

      menuEl.appendChild(newlink);

      updateControlNames();
      newlink.querySelector("input.lab")?.focus();
      announce(
        "Link added at position " + rows().length + " of " + rows().length
      );
    });
  }

  // Initialize empty state correctly on load
  updateEmptyMenuVisibility();
  updateControlNames();
})();
