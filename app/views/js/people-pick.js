// The people who publish with Blot, on Discover and under the homepage's
// hero (partials/discover-people-items.html): every featured person comes
// with the page, the first few shown. The page is cached (the proxy keeps
// the homepage until the next deploy), so a random few are picked here
// each time it's loaded, moved to the front of the list and shown, the
// rest hidden (.is-unpicked, css/discover.css); a last item that isn't a
// person (the homepage's button on to Discover) stays last. The few hold
// as many people from each group (data-group) as they can, and each bio
// once if they can (documentation/featured/mix.js), in a random order.

const mix = require("../../documentation/featured/mix");

function pick() {
  document.querySelectorAll("ul[data-people-pick]").forEach((list) => {
    const count = parseInt(list.getAttribute("data-people-pick"), 10);
    let people = Array.from(list.children).filter((item) =>
      item.hasAttribute("data-person")
    );

    // Shown once picked (css/discover.css), so the few the page came with
    // don't flash up first
    if (!count || people.length <= count) {
      const last = Array.from(list.children).find(
        (item) => !item.hasAttribute("data-person")
      );
      mix
        .shuffleFirst(people, people.length)
        .forEach((person) => list.insertBefore(person, last || null));
      list.classList.add("is-picked");
      people.forEach(fadeIn);
      return;
    }

    // The group to start with, if the list names one (data-people-lead)
    const lead = list.getAttribute("data-people-lead");
    people = mix(
      people,
      (person) => (person.getAttribute("data-group") === "1" ? 1 : 0),
      lead === "0" || lead === "1" ? Number(lead) : undefined,
      (person) => {
        const bio = person.querySelector(".discover-people-bio");
        return bio ? bio.textContent : "";
      }
    );

    // The few shown in a random order of their own, so the groups don't
    // show in turn
    people = mix.shuffleFirst(people, count);

    const last = Array.from(list.children).find(
      (item) => !item.hasAttribute("data-person")
    );

    people.forEach((person, i) => {
      person.classList.toggle("is-unpicked", i >= count);
      list.insertBefore(person, last || null);
    });

    list.classList.add("is-picked");
    people.slice(0, count).forEach(fadeIn);
  });
}

// Each person shown fades in once their avatar has loaded, in whatever
// order they load (css/fade.css): one still loading is faded by
// partials/head.html's listener when it arrives; one already loaded, and
// shown at once by partials/footer.html while the list was hidden, fades
// in now instead
function fadeIn(person) {
  const group = person.querySelector("[data-fade-group]");
  const image = person.querySelector("img[data-fade]");
  if (!group || !image || !image.classList.contains("is-loaded")) return;

  [group, image].forEach((element) => {
    element.classList.remove("is-instant", "is-fade-in");
    // Read layout so the animation starts again
    void element.offsetWidth;
    element.classList.add("is-fade-in");
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", pick);
} else {
  pick();
}
