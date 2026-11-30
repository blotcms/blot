// The public footer's "Updated 30 November 2026." (partials/footer.html)
// becomes "Updated 14 hours ago.", from the <time>'s datetime, once on load.

const UNITS = [
  ["year", 365 * 24 * 60 * 60],
  ["month", 30 * 24 * 60 * 60],
  ["day", 24 * 60 * 60],
  ["hour", 60 * 60],
  ["minute", 60],
];

function ago(date) {
  const seconds = Math.floor((Date.now() - date.getTime()) / 1000);
  if (seconds < 60) return "just now";
  for (const [unit, size] of UNITS) {
    const count = Math.floor(seconds / size);
    if (count >= 1) return `${count} ${unit}${count === 1 ? "" : "s"} ago`;
  }
  return "just now";
}

const time = document.querySelector("[data-footer-updated] time");

if (time) {
  const date = new Date(time.getAttribute("datetime"));
  if (!isNaN(date)) time.textContent = ago(date);
}
