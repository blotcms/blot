// The people lists (documentation/discover.js on the server, js/people-pick.js
// in the browser) show a random few featured sites, as many from group 0 as
// from group 1 (sites.txt, documentation/featured/build.js). This puts them
// in a random order that takes from the two groups in turn, starting with
// lead (0 or 1) or else either, so any first few hold the groups in equal
// numbers, or one more of the first when the few are odd. Once a group runs
// out the rest of the other follow. groupOf reads an item's group; anything
// but 1 counts as 0.
//
// bioOf, if given, reads an item's bio ("writer", "designer"). Each turn
// takes the group's next item whose bio hasn't come up in that group yet,
// so the first few show each bio at most once per group (one artist from
// each is fine) while there are enough different ones. It also prefers
// one whose bio differs from the item before it, so the two artists don't
// sit side by side.

function shuffle(items) {
  const copy = items.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

// "Writer." and "writer" are the same bio
const normalise = (bio) =>
  String(bio || "")
    .trim()
    .toLowerCase()
    .replace(/\.$/, "");

module.exports = function mix(items, groupOf, lead, bioOf) {
  const groups = [[], []];
  for (const item of items) groups[groupOf(item) === 1 ? 1 : 0].push(item);

  const shuffled = groups.map(shuffle);
  const [first, second] =
    lead === 0 || lead === 1
      ? [shuffled[lead], shuffled[1 - lead]]
      : shuffle(shuffled);

  const bio = (item) => (bioOf ? normalise(bioOf(item)) : "");
  const mixed = [];

  // Moves the best next item of a group onto the end of mixed: one whose
  // bio is new to the group and differs from the item before, else new to
  // the group, else differing from the item before, else the next
  const take = (group, seen) => {
    if (!group.length) return;
    let index = 0;
    if (bioOf) {
      const previous = mixed.length ? bio(mixed[mixed.length - 1]) : "";
      const fresh = (item) => !bio(item) || !seen.has(bio(item));
      const apart = (item) => !bio(item) || bio(item) !== previous;
      for (const test of [(item) => fresh(item) && apart(item), fresh, apart]) {
        index = group.findIndex(test);
        if (index !== -1) break;
      }
      if (index === -1) index = 0;
    }
    const [item] = group.splice(index, 1);
    if (bio(item)) seen.add(bio(item));
    mixed.push(item);
  };

  const seenFirst = new Set();
  const seenSecond = new Set();
  while (first.length || second.length) {
    take(first, seenFirst);
    take(second, seenSecond);
  }

  return mixed;
};

// The first count items in a random order, the rest as they were: once mix
// has chosen the few to show, so the groups don't show in turn
// (woman, man, woman, ...)
module.exports.shuffleFirst = (items, count) =>
  shuffle(items.slice(0, count)).concat(items.slice(count));
