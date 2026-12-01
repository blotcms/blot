import { execFile } from "child_process";
import { promisify } from "util";
import { lookup } from "dns/promises";
import { homedir } from "os";
import { join } from "path";
import fs from "fs-extra";
import { remoteServer, Authorization } from "./config.js";
import clfdate from "./util/clfdate.js";

// Blot checks this Mac every minute (/stats), but when that fails Blot can't
// tell whether the Mac lost its connection, the hosting provider dropped
// Blot's traffic, or something in between broke. So the Mac checks too: every
// minute it asks Blot (/ping) and, as a control, a site that isn't Blot. When
// either fails it records the network as it sees it there and then, while the
// outage is still on, and repeats that every ten minutes until both answer.
// /stats reports the result, so Blot's emails can say which kind of outage it
// was, and each outage is kept in OUTAGE_FILE with its diagnostics, which is
// what the hosting provider needs to look into it.

const run = promisify(execFile);

const CHECK_EVERY_MS = 60 * 1000;
const TIMEOUT_MS = 10 * 1000;
const DIAGNOSE_AGAIN_MS = 10 * 60 * 1000;
const KEEP_OUTAGES = 20;
const OUTAGE_FILE =
  process.env.NETWORK_OUTAGE_FILE ||
  join(
    homedir(),
    "Library/Application Support/blot-macserver/network-outages.json"
  );

// Apple's captive-portal check: tiny, always up, and not Blot
const CONTROL_URL = "http://captive.apple.com/hotspot-detect.html";
const OUTSIDE_IP = "1.1.1.1";

const blotURL = new URL(remoteServer);
const blotHost = blotURL.hostname;
const blotPort = blotURL.port || (blotURL.protocol === "https:" ? "443" : "80");

let current = null; // the outage in progress, if any
let lastOutage = null;
let lastCheckAt = null;

const describeError = (error) => {
  const cause = error && error.cause;
  const code = (cause && (cause.code || cause.name)) || error.name || "Error";
  const message = (cause && cause.message) || error.message || String(error);
  return `${code}: ${message}`;
};

const probe = async (url, options = {}) => {
  const startedAt = Date.now();
  try {
    const res = await fetch(url, {
      ...options,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    // any HTTP answer means the network path works
    return { ok: true, status: res.status, ms: Date.now() - startedAt };
  } catch (error) {
    return {
      ok: false,
      error: describeError(error),
      ms: Date.now() - startedAt,
    };
  }
};

// Runs a command and keeps its output whatever its exit code: a ping that
// gets no reply exits 2, and that is the answer we want
const command = async (file, args, timeout = 20 * 1000) => {
  const line = [file, ...args].join(" ");
  try {
    const { stdout, stderr } = await run(file, args, { timeout });
    return { command: line, output: (stdout + stderr).trim() };
  } catch (error) {
    const output = [error.stdout, error.stderr].filter(Boolean).join("").trim();
    const reason = error.killed
      ? `timed out after ${timeout}ms`
      : `exit ${error.code}`;
    return {
      command: line,
      output: output ? `${output}\n(${reason})` : `(${reason})`,
    };
  }
};

const defaultGateway = (routeOutput) => {
  const match = /gateway:\s*(\S+)/.exec(routeOutput || "");
  return match ? match[1] : null;
};

// What the hosting provider asks for: the interface, routes and DNS, whether
// the gateway, the outside world and Blot answer, and where the route to
// Blot stops
const diagnose = async () => {
  const at = new Date().toISOString();
  const route = await command("route", ["-n", "get", "default"]);
  const gateway = defaultGateway(route.output);

  let blotAddress = null;
  let dnsResult;
  try {
    const { address } = await lookup(blotHost);
    blotAddress = address;
    dnsResult = { command: `dns lookup ${blotHost}`, output: address };
  } catch (error) {
    dnsResult = {
      command: `dns lookup ${blotHost}`,
      output: describeError(error),
    };
  }
  const target = blotAddress || blotHost;

  const results = [
    route,
    await command("ifconfig", ["en0"]),
    await command("netstat", ["-rn", "-f", "inet"]),
    dnsResult,
    gateway
      ? await command("ping", ["-c", "3", "-t", "5", gateway])
      : { command: "ping <gateway>", output: "(no default gateway)" },
    await command("ping", ["-c", "3", "-t", "5", OUTSIDE_IP]),
    await command("ping", ["-c", "3", "-t", "5", target]),
    await command("nc", ["-z", "-v", "-G", "5", "-w", "5", target, blotPort]),
    await command(
      "traceroute",
      ["-n", "-w", "2", "-q", "1", "-m", "20", target],
      60 * 1000
    ),
  ];

  console.log(clfdate(), `Network diagnostics (${at}):`);
  for (const { command: line, output } of results) {
    console.log(clfdate(), `$ ${line}\n${output}`);
  }

  return { at, results };
};

const saveOutage = async (outage) => {
  try {
    let outages = [];
    try {
      outages = await fs.readJson(OUTAGE_FILE);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    // An outage is saved after each round of diagnostics and again when it
    // ends, so a restart mid-outage keeps what was gathered: replace the
    // earlier copy of the same outage rather than add another
    const index = outages.findIndex((o) => o.startedAt === outage.startedAt);
    if (index === -1) outages.push(outage);
    else outages[index] = outage;
    await fs.outputJson(OUTAGE_FILE, outages.slice(-KEEP_OUTAGES), {
      spaces: 2,
    });
  } catch (error) {
    console.error(clfdate(), "Could not save network outage:", error);
  }
};

// offline: neither Blot nor the control answered, so the Mac's own
// connection (or its provider's network) is down.
// blot_unreachable: the control answered but Blot didn't, so the fault is
// between this Mac and Blot: Blot itself, the route, or a block on either
// side.
const classify = (blot, control) => {
  if (blot.ok) return "ok";
  return control.ok ? "blot_unreachable" : "offline";
};

const summary = (outage) => ({
  kind: outage.kind,
  started_at: outage.startedAt,
  ended_at: outage.endedAt || null,
  minutes: Math.round(
    ((outage.endedAt ? Date.parse(outage.endedAt) : Date.now()) -
      Date.parse(outage.startedAt)) /
      60000
  ),
  blot_error: outage.blotError,
  control_error: outage.controlError,
  diagnostics_runs: outage.diagnostics.length,
});

let diagnosing = false;

const runDiagnostics = async (outage) => {
  if (diagnosing) return;
  diagnosing = true;
  try {
    outage.diagnostics.push(await diagnose());
    outage.lastDiagnosedAt = Date.now();
    await saveOutage(outage);
  } catch (error) {
    console.error(clfdate(), "Network diagnostics failed:", error);
  } finally {
    diagnosing = false;
  }
};

const check = async () => {
  const [blot, control] = await Promise.all([
    probe(remoteServer + "/ping", { headers: { Authorization } }),
    probe(CONTROL_URL),
  ]);
  lastCheckAt = new Date().toISOString();
  const kind = classify(blot, control);

  if (kind === "ok") {
    if (!control.ok) {
      console.log(
        clfdate(),
        `Network check: control failed (${control.error})`
      );
    }
    if (current) {
      current.endedAt = lastCheckAt;
      current.blotRecovery = blot;
      lastOutage = summary(current);
      console.log(clfdate(), "Network recovered:", lastOutage);
      await saveOutage(current);
      current = null;
    }
    return;
  }

  console.error(
    clfdate(),
    `Network check failed (${kind}): Blot ${blot.ok ? "ok" : blot.error}; control ${
      control.ok ? "ok" : control.error
    }`
  );

  if (!current) {
    current = {
      kind,
      startedAt: lastCheckAt,
      blotError: blot.error,
      controlError: control.ok ? null : control.error,
      diagnostics: [],
      lastDiagnosedAt: 0,
    };
  } else if (kind === "offline") {
    // an outage that was only Blot and spreads counts as offline
    current.kind = "offline";
    current.controlError = control.error;
  }

  if (Date.now() - current.lastDiagnosedAt >= DIAGNOSE_AGAIN_MS) {
    await runDiagnostics(current);
  }
};

export const networkStatus = () => ({
  state: current ? current.kind : "ok",
  last_check_at: lastCheckAt,
  current_outage: current ? summary(current) : null,
  last_outage: lastOutage,
});

export default () => {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await check();
    } catch (error) {
      console.error(clfdate(), "Network check error:", error);
    } finally {
      running = false;
    }
  };
  tick();
  setInterval(tick, CHECK_EVERY_MS).unref();
};
