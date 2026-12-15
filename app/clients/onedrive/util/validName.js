const FORBIDDEN = /["*:<>?\\|]/;
const DEVICE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

// Control characters, by code
function hasControl(text) {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 32) return true;
  }
  return false;
}

function validSegment(name) {
  if (!name || name === "." || name === "..") return false;
  if (name.length > 255) return false;
  if (FORBIDDEN.test(name) || hasControl(name)) return false;
  if (name !== name.trim()) return false;
  if (name.endsWith(".")) return false;
  if (DEVICE.test(name)) return false;
  if (name.toLowerCase().includes("_vti_")) return false;
  if (name.toLowerCase() === ".lock") return false;
  return true;
}

// Whether OneDrive accepts every part of a path ("/a/b.txt" or "a/b.txt").
// desktop.ini is accepted in practice, so it is allowed.
module.exports = function validName(path) {
  const segments = String(path || "")
    .split("/")
    .filter((segment) => segment !== "");

  return segments.length > 0 && segments.every(validSegment);
};
