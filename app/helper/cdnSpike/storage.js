// Writes to a site's replicated storage zone (#3259), named in its CDN
// settings (site.js). The zone's credentials come from the CDN's API, so no
// other secret is needed.
const api = require("./api");

const TIMEOUT_MS = 30000;

const zones = new Map();

async function credentials(name) {
  if (!zones.has(name)) {
    const found = await api.storageZone(name);
    zones.set(name, {
      id: found.Id,
      name: found.Name,
      host: found.StorageHostname || "storage.bunnycdn.com",
      password: found.Password,
    });
  }
  return zones.get(name);
}

// A path in the zone, e.g. "bench-post-03" or "_cdn/template/x/style.css",
// encoded one segment at a time
function url(host, name, path) {
  const encoded = path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `https://${host}/${name}/${encoded}`;
}

async function send(name, method, path, body) {
  const { host, password } = await credentials(name);
  const res = await fetch(url(host, name, path), {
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
    if (res.status === 401) zones.delete(name);
    const text = await res.text().catch(() => "");
    throw new Error(
      `storage ${method} ${path}: ${res.status} ${text}`.slice(0, 300)
    );
  }
}

exports.zone = credentials;
exports.put = (name, path, body) => send(name, "PUT", path, body);
exports.remove = (name, path) => send(name, "DELETE", path);
