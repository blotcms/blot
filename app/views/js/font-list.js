// The fonts page (templates/fonts.html): the types and the search over the
// fonts, filtering them in the page. Without this script every font shows
// and the controls stay hidden.

function setUp(page) {
  const controls = page.querySelector(".font-list-controls");
  const buttons = page.querySelectorAll("[data-font-filter]");
  const search = page.querySelector("[data-font-search]");
  const status = page.querySelector("[data-font-status]");
  const fonts = page.querySelectorAll("[data-font-tags]");

  let type = "";

  const filter = () => {
    const query = search.value.trim().toLowerCase();
    let shown = 0;
    fonts.forEach((font) => {
      const tags = font.getAttribute("data-font-tags").split(" ");
      const name = font.getAttribute("data-font-name").toLowerCase();
      const show = (!type || tags.includes(type)) && name.includes(query);
      font.hidden = !show;
      if (show) shown++;
    });
    status.textContent = shown
      ? ""
      : query
        ? "No fonts found for “" + search.value.trim() + "”"
        : "No fonts";
  };

  buttons.forEach((button) => {
    button.addEventListener("click", () => {
      type = button.getAttribute("data-font-filter");
      buttons.forEach((other) => {
        const selected = other === button;
        other.classList.toggle("is-selected", selected);
        other.setAttribute("aria-pressed", String(selected));
      });
      filter();
    });
  });

  search.addEventListener("input", filter);
  controls.hidden = false;
}

document.querySelectorAll("[data-font-list]").forEach(setUp);
