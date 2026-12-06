// The people lists (documentation/discover.js on the server, js/people-pick.js
// in the browser) show a random few featured sites, as many from group 0 as
// from group 1 (sites.txt, documentation/featured/build.js). This puts them
// in a random order that takes from the two groups in turn, starting with
// lead (0 or 1) or else either, so any first few hold the groups in equal
// numbers, or one more of the first when the few are odd. Once a group runs
// out the rest of the other follow. groupOf reads an item's group; anything
// but 1 counts as 0.

function shuffle(items) {
  const copy = items.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

module.exports = function mix(items, groupOf, lead) {
  const groups = [[], []];
  for (const item of items) groups[groupOf(item) === 1 ? 1 : 0].push(item);

  const shuffled = groups.map(shuffle);
  const [first, second] =
    lead === 0 || lead === 1
      ? [shuffled[lead], shuffled[1 - lead]]
      : shuffle(shuffled);
  const mixed = [];

  for (let i = 0; i < Math.max(first.length, second.length); i++) {
    if (i < first.length) mixed.push(first[i]);
    if (i < second.length) mixed.push(second[i]);
  }

  return mixed;
};
