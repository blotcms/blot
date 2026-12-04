let instance;

// The list of fonts (controls/font-picker-popup.html) that every font
// control on the page opens. The template editor has one, at the end of the
// page. The brochure's template pages (js/template-customise.js) make one
// for each template shown, inside the control's own part of the page, since
// in the modal <dialog> nothing outside it can be clicked: there it is
// positioned against the window (fixed), and once the page around it is
// replaced it stops listening to the document.
function createFontPicker(container, options) {
  const fixed = !!(options && options.fixed);

  if (!container) {
    container = document.createElement("div");
    container.className = "template-font-picker";
    container.dataset.templateFontPicker = "true";
    container.hidden = true;
    container.innerHTML =
      "<div data-font-picker-filters></div><div data-font-picker-options></div>";
  }

  if (!fixed && container.parentElement !== document.body) {
    document.body.appendChild(container);
  }

  if (fixed) container.style.position = "fixed";

  if (!container.hasAttribute("tabindex")) {
    container.setAttribute("tabindex", "-1");
  }

  container.setAttribute("aria-hidden", container.hidden ? "true" : "false");

  const filtersRoot = container.querySelector("[data-font-picker-filters]");
  const optionsRoot = container.querySelector("[data-font-picker-options]");

  const filterButtons = filtersRoot
    ? Array.from(filtersRoot.querySelectorAll("[data-font-picker-filter]"))
    : [];
  const optionButtons = optionsRoot
    ? Array.from(optionsRoot.querySelectorAll("[data-font-option-id]"))
    : [];

  const updateMoreIndicator = () => {
    if (!optionsRoot) return;
    const hasMore =
      optionsRoot.scrollHeight >
      optionsRoot.clientHeight + optionsRoot.scrollTop + 1;
    container.classList.toggle("has-more-options", hasMore);
  };

  let currentFilter = filtersRoot
    ? filtersRoot.dataset.fontPickerDefaultFilter || "all"
    : "all";
  let activeContext = null;
  let hideTimer = null;
  let transitionTimer = null;

  const cancelHide = () => {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  };

  const cancelTransition = () => {
    if (transitionTimer) {
      clearTimeout(transitionTimer);
      transitionTimer = null;
    }
  };

  const scheduleHide = () => {
    cancelHide();
    hideTimer = setTimeout(() => {
      hide();
    }, 150);
  };

  const applyFilter = (filter) => {
    currentFilter = filter;
    filterButtons.forEach((button) => {
      const isActive = button.dataset.fontPickerFilter === filter;
      button.classList.toggle("is-active", isActive);
      button.setAttribute("aria-pressed", isActive ? "true" : "false");
    });

    optionButtons.forEach((button) => {
      const tags = (button.dataset.fontTags || "").split(" ").filter(Boolean);
      const shouldShow = filter === "all" || tags.indexOf(filter) > -1;
      button.style.display = shouldShow ? "block" : "none";
    });

    if (optionsRoot) {
      optionsRoot.scrollTop = 0;
      updateMoreIndicator();
    }
  };

  // The current font is marked pressed
  const highlightSelection = (id) => {
    optionButtons.forEach((button) => {
      const current = !!id && button.dataset.fontOptionId === id;
      button.setAttribute("aria-pressed", current ? "true" : "false");
    });
  };

  const position = (anchor) => {
    if (!anchor) return;

    const rect = anchor.getBoundingClientRect();
    const scrollY = fixed ? 0 : window.scrollY || window.pageYOffset;
    const scrollX = fixed ? 0 : window.scrollX || window.pageXOffset;

    let top = scrollY + rect.bottom + 6;

    // A fixed list can't be scrolled to, so it fits in the window: above
    // its trigger when there is more room there, and no taller than the room
    if (fixed) {
      const below = window.innerHeight - rect.bottom - 14;
      const above = rect.top - 14;
      container.style.maxHeight = "";
      const height = container.offsetHeight;
      const room = height > below && above > below ? above : below;
      container.style.maxHeight = Math.max(room, 120) + "px";
      if (room === above) top = rect.top - 6 - Math.min(height, room);
    }

    const filterWidth = filtersRoot ? filtersRoot.scrollWidth + 2 : 0;
    container.style.width = Math.max(rect.width, filterWidth) + "px";

    const viewportWidth =
      document.documentElement.clientWidth || window.innerWidth;

    const containerWidth = container.offsetWidth;
    let left = scrollX + rect.left;

    const maxLeft = scrollX + viewportWidth - containerWidth - 16;
    const minLeft = scrollX + 8;

    if (!Number.isNaN(maxLeft)) {
      left = Math.min(left, maxLeft);
    }

    left = Math.max(left, minLeft);

    container.style.top = top + "px";
    container.style.left = left + "px";
  };

  const hide = () => {
    cancelHide();
    const context = activeContext;
    activeContext = null;

    container.classList.remove("is-visible");
    container.setAttribute("aria-hidden", "true");

    if (context && context.onHide) {
      context.onHide();
    }

    cancelTransition();
    transitionTimer = setTimeout(() => {
      if (!activeContext && !container.classList.contains("is-visible")) {
        container.hidden = true;
      }
      transitionTimer = null;
    }, 180);
  };

  const show = (context) => {
    if (!context || !context.anchor) return;

    cancelHide();
    cancelTransition();

    if (
      activeContext &&
      activeContext.onHide &&
      activeContext.anchor !== context.anchor
    ) {
      activeContext.onHide();
    }

    activeContext = context;
    container.hidden = false;
    container.setAttribute("aria-hidden", "false");
    highlightSelection(context.currentValue);

    requestAnimationFrame(() => {
      position(context.anchor);
      updateMoreIndicator();
      requestAnimationFrame(() => {
        if (activeContext === context) {
          container.classList.add("is-visible");
        }
      });
    });
  };

  filterButtons.forEach((button) => {
    button.addEventListener("click", (event) => {
      event.preventDefault();
      applyFilter(button.dataset.fontPickerFilter || "all");
    });
  });

  if (optionsRoot) {
    optionsRoot.addEventListener("scroll", updateMoreIndicator, {
      passive: true,
    });
  }

  optionButtons.forEach((button) => {
    button.addEventListener("click", (event) => {
      event.preventDefault();
      if (!activeContext) return;

      const option = {
        id: button.dataset.fontOptionId,
        html: button.innerHTML.trim(),
      };

      const anchor = activeContext.anchor;
      const hadFocus = container.contains(document.activeElement);

      if (activeContext.onSelect) {
        activeContext.onSelect(option);
      }

      hide();
      // Keyboard users picked this option from inside the list
      if (hadFocus && anchor) anchor.focus();
    });
  });

  if (filtersRoot && !filterButtons.length) {
    currentFilter = "all";
  }

  applyFilter(currentFilter);

  const onDocumentClick = (event) => {
    if (removed()) return;
    if (!activeContext) return;
    const anchor = activeContext.anchor;
    if (container.contains(event.target)) return;
    if (anchor && anchor.contains(event.target)) return;
    hide();
  };

  const onDocumentKeydown = (event) => {
    if (removed()) return;
    if (event.key === "Escape") {
      const anchor = activeContext && activeContext.anchor;
      const hadFocus = container.contains(document.activeElement);
      hide();
      if (hadFocus && anchor) anchor.focus();
    }
  };

  document.addEventListener("click", onDocumentClick);
  document.addEventListener("keydown", onDocumentKeydown);

  // Leaving the list by keyboard (Tab out) closes it, like leaving the trigger
  container.addEventListener("focusout", (event) => {
    const next = event.relatedTarget;
    if (!activeContext || !next) return;
    if (container.contains(next)) return;
    if (activeContext.anchor && activeContext.anchor.contains(next)) return;
    scheduleHide();
  });

  // The list is at the end of the page, so a keyboard user opening it from
  // its trigger is moved into it.
  const focusFirst = () => {
    const first = optionButtons.find(
      (button) => button.style.display !== "none"
    );
    if (first) first.focus();
  };

  const reposition = () => {
    if (removed()) return;
    if (activeContext) {
      position(activeContext.anchor);
    }
  };

  window.addEventListener("resize", reposition);
  window.addEventListener("scroll", reposition, true);

  // A fixed picker goes with the page it was made for: once that is
  // replaced, it stops listening. The editor's is never removed.
  function removed() {
    if (!fixed || container.isConnected) return false;
    document.removeEventListener("click", onDocumentClick);
    document.removeEventListener("keydown", onDocumentKeydown);
    window.removeEventListener("resize", reposition);
    window.removeEventListener("scroll", reposition, true);
    return true;
  }

  return {
    element: container,
    show,
    hide,
    scheduleHide,
    cancelHide,
    focusFirst,
  };
}

// The template editor's picker, made once
module.exports = function getFontPicker() {
  if (!instance) {
    instance = createFontPicker(
      document.querySelector("[data-template-font-picker]")
    );
  }

  return instance;
};

module.exports.createFontPicker = createFontPicker;
