const net = require("net");
const config = require("../../../config");

// When the Mac stops answering /stats, these probes say what kind of failure
// it is from Blot's side, for the "iCloud server down" email: whether the Mac
// accepts connections on the macserver's port and on ssh, and whether Blot can
// reach somewhere that isn't the Mac (if not, the fault is Blot's network).
// The Mac's own view (macserver/networkCheck.js) arrives with the first /stats
// after it recovers, in the recovery email.

const TIMEOUT_MS = 10 * 1000;
const CONTROL_URL = "http://captive.apple.com/hotspot-detect.html";

const tcp = (host, port) =>
  new Promise((resolve) => {
    const startedAt = Date.now();
    const socket = net.connect({ host, port: Number(port) });
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({
        target: `tcp ${host}:${port}`,
        ms: Date.now() - startedAt,
        ...result,
      });
    };
    socket.setTimeout(TIMEOUT_MS, () =>
      done({ ok: false, error: "timed out" })
    );
    socket.once("connect", () => done({ ok: true }));
    socket.once("error", (error) =>
      done({ ok: false, error: error.code || error.message })
    );
  });

const http = async (url) => {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: "manual",
    });
    return {
      target: `http ${new URL(url).hostname}`,
      ok: true,
      status: res.status,
      ms: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      target: `http ${new URL(url).hostname}`,
      ok: false,
      // fetch rejects with "fetch failed" and the network error's code
      // (ECONNREFUSED, ENOTFOUND) on its cause
      error:
        error.name === "AbortError"
          ? "timed out"
          : (error.cause && error.cause.code) || error.code || error.message,
      ms: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
  }
};

const verdict = ({ macserver, ssh, control }) => {
  if (!control.ok)
    return "Blot could not reach the control site either, so Blot's own network is the likely fault.";
  if (macserver.ok)
    return "The Mac accepts connections on the macserver's port, so the network is fine and the macserver itself is slow or stuck.";
  if (ssh.ok)
    return "The Mac answers on ssh but not on the macserver's port: the macserver is down, or that port is blocked.";
  return "The Mac doesn't answer on any port, so the Mac, its provider's network or the route to it is down, or the provider is blocking Blot. The Mac's own check, in the recovery email, tells these apart.";
};

module.exports = async () => {
  const { hostname, port } = new URL(config.icloud.server_address);
  const [macserver, ssh, control] = await Promise.all([
    tcp(hostname, port || 80),
    tcp(hostname, 22),
    http(CONTROL_URL),
  ]);
  const probes = [macserver, ssh, control];
  return {
    probes,
    lines: probes.map(
      (p) => `${p.target}: ${p.ok ? "ok" : p.error} (${p.ms}ms)`
    ),
    verdict: verdict({ macserver, ssh, control }),
  };
};
