// Writes to a site's replicated storage zone (#3259), named in its CDN
// settings (site.js), which the pull zone uses as its storage cache. The
// zone's credentials come from the CDN's API, so no other secret is needed.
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

// A path ending in "/" is a folder: listed with GET, deleted whole with
// DELETE
async function send(name, method, path, body, type) {
  const { host, password } = await credentials(name);
  const headers = { AccessKey: password };
  // The type the storage cache serves the file with
  if (type) headers["Override-Content-Type"] = type;
  const res = await fetch(url(host, name, path), {
    method,
    headers,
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
  return method === "GET" ? res.json() : null;
}

exports.zone = credentials;
exports.put = (name, path, body, type) => send(name, "PUT", path, body, type);
exports.remove = (name, path) => send(name, "DELETE", path);
// [{ ObjectName, IsDirectory, ... }] in a folder, a path ending in "/"
exports.list = (name, path) => send(name, "GET", path);
