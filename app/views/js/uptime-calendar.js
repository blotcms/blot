// The hosting page's calendar (how/configure/hosting.html): hovering a day
// shows its date and downtime in the homepage's popover, centred 8px above
// the dot and kept inside the window. Only for pointers which hover; the
// calendar's label describes it to screen readers.
const GAP = 8;
const MARGIN = 8;

if (window.matchMedia && window.matchMedia("(hover: hover)").matches) {
  document.addEventListener("mouseover", (event) => {
    const day = event.target.closest(
      ".uptime-calendar-week .uptime-calendar-day:not(.is-outside)"
    );
    const calendar = event.target.closest(".uptime-calendar");
    if (!calendar) return;
    const tip = calendar.querySelector(".uptime-calendar-tip");
    if (!tip) return;
    if (!day) return tip.classList.remove("open");

    // "7 Dec 2025: no downtime" → the date, then what happened
    const text = day.getAttribute("data-tip");
    const split = text.indexOf(": ");
    const status = split === -1 ? "" : text.slice(split + 2);
    tip.querySelector(".discover-popover-name").textContent =
      split === -1 ? text : text.slice(0, split);
    tip.querySelector(".discover-popover-address").textContent =
      status.charAt(0).toUpperCase() + status.slice(1);
    tip.classList.add("open");

    const rect = day.getBoundingClientRect();
    const width = tip.offsetWidth;
    const height = tip.offsetHeight;
    const left = Math.max(
      MARGIN,
      Math.min(
        rect.left + rect.width / 2 - width / 2,
        document.documentElement.clientWidth - width - MARGIN
      )
    );
    let top = rect.top - GAP - height;
    if (top < MARGIN) top = rect.bottom + GAP;
    tip.style.left = Math.round(left) + "px";
    tip.style.top = Math.round(top) + "px";
  });

  document.addEventListener("mouseout", (event) => {
    const calendar = event.target.closest(".uptime-calendar");
    const to = event.relatedTarget;
    if (!calendar || (to && to.closest && to.closest(".uptime-calendar")))
      return;
    const tip = calendar.querySelector(".uptime-calendar-tip");
    if (tip) tip.classList.remove("open");
  });

  window.addEventListener(
    "scroll",
    () =>
      document
        .querySelectorAll(".uptime-calendar-tip.open")
        .forEach((tip) => tip.classList.remove("open")),
    { passive: true }
  );
}
