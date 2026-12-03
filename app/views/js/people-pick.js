// The people who publish with Blot, on Discover and under the homepage's
// hero (partials/discover-people-items.html): every featured person comes
// with the page, the first few shown. The page is cached (the proxy keeps
// the homepage until the next deploy), so a random few are picked here
// each time it's loaded, moved to the front of the list and shown, the
// rest hidden (.is-unpicked, css/discover.css); a last item that isn't a
// person (the homepage's button on to Discover) stays last.

function pick() {
  document.querySelectorAll("ul[data-people-pick]").forEach((list) => {
    const count = parseInt(list.getAttribute("data-people-pick"), 10);
    const people = Array.from(list.children).filter((item) =>
      item.hasAttribute("data-person")
    );

    if (!count || people.length <= count) return;

    for (let i = people.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [people[i], people[j]] = [people[j], people[i]];
    }

    const last = Array.from(list.children).find(
      (item) => !item.hasAttribute("data-person")
    );

    people.forEach((person, i) => {
      person.classList.toggle("is-unpicked", i >= count);
      list.insertBefore(person, last || null);
    });
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", pick);
} else {
  pick();
}
