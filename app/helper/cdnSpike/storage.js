// Writes to the prototype's replicated storage zone (#3259). The zone's
// credentials come from the CDN's API, so no other secret is needed.
const api = require("./api");

const NAME = process.env.BLOT_CDN_SPIKE_STORAGE || "org-spike-storage";
const TIMEOUT_MS = 30000;

let zone = null;

async function credentials() {
  if (!zone) {
    const found = await api.storageZone(NAME);
    zone = {
      id: found.Id,
      name: found.Name,
      host: found.StorageHostname || "storage.bunnycdn.com",
      password: found.Password,
    };
  }
  return zone;
}

// A path in the zone, e.g. "bench-post-03" or "_cdn/template/x/style.css",
// encoded one segment at a time
function url(host, path) {
  const encoded = path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `https://${host}/${NAME}/${encoded}`;
}

async function send(method, path, body) {
  const { host, password } = await credentials();
  const res = await fetch(url(host, path), {
    method,
    headers: {
      AccessKey: password,
      "Content-Type": "application/octet-stream",
    },
    body,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  // A file that is already gone is fine to delete
  if (!res.ok && !(method === "DELETE" && res.status === 404)) {
    if (res.status === 401) zone = null;
    const text = await res.text().catch(() => "");
    throw new Error(
      `storage ${method} ${path}: ${res.status} ${text}`.slice(0, 300)
    );
  }
}

exports.zone = credentials;
exports.put = (path, body) => send("PUT", path, body);
exports.remove = (path) => send("DELETE", path);
