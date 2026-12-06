// Draws the map on the Hosting guide (app/views/how/configure/hosting.html):
// our servers in Oregon and the CDN's edge servers, on Tobler’s hyperelliptical
// projection, written to app/views/images/configure/hosting-map.svg.
// The edges are the CDN tier's locations (config/storage-bucket/README.md,
// the pull zone). Its packages aren't the app's, so install them aside:
//
//   mkdir /tmp/hosting-map && cd /tmp/hosting-map && npm i d3-geo d3-geo-projection topojson-client world-atlas
//   cp <repo>/scripts/development/hosting-map/build.mjs . && node build.mjs <repo>/app/views/images/configure/hosting-map.svg
import * as geo from "d3-geo";
import * as gp from "d3-geo-projection";
import { feature } from "topojson-client";
import fs from "fs";
const world = JSON.parse(
  fs.readFileSync(
    new URL("./node_modules/world-atlas/land-110m.json", import.meta.url)
  )
);
const land = feature(world, world.objects.land);
const out = process.argv[2];
// [name, lon, lat, label side]
const EDGES = [
  ["Los Angeles", -118.24, 34.05, "l"],
  ["Dallas", -96.8, 32.78, "bl"],
  ["Chicago", -87.63, 41.88, "r"],
  ["Miami", -80.19, 25.76, "r"],
  ["São Paulo", -46.63, -23.55, "r"],
  ["Paris", 2.35, 48.86, "l"],
  ["Frankfurt", 8.68, 50.11, "r"],
  ["Singapore", 103.82, 1.35, "r"],
  ["Hong Kong", 114.17, 22.32, "r"],
  ["Tokyo", 139.69, 35.68, "r"],
];
const ORIGIN = ["Oregon", -120.5, 44.0, "l"];
// The land and sea fade to half-opacity white towards the poles.
// Tobler's hyperelliptical projection with his own parameters (alpha 0,
// k 2.5, gamma 1.183136, d3's defaults): equal-area, with rounded
// corners. The height follows from the projection's shape at this width
const W = 960;
const projection = gp.geoHyperelliptical();
const sphere = { type: "Sphere" };
projection.fitWidth(W - 8, sphere);
const [[, top], [, bottom]] = geo.geoPath(projection).bounds(sphere);
const H = Math.ceil(bottom - top) + 8;
projection.fitExtent(
  [
    [4, 4],
    [W - 4, H - 4],
  ],
  sphere
);
const path = geo.geoPath(projection).digits(0);
const r = (n) => +n.toFixed(1);
const label = ([n, lon, lat, side], cls) => {
  const [x, y] = projection([lon, lat]);
  const t =
    side === "l"
      ? [x - 7, y + 6, "end"]
      : side === "bl"
        ? [x + 4, y + 20, "end"]
        : side === "b"
          ? [x, y + 20, "middle"]
          : [x + 7, y + 6, "start"];
  return {
    x: r(x),
    y: r(y),
    tx: r(t[0]),
    ty: r(t[1]),
    anchor: t[2],
    n,
    cls,
  };
};
const dots = EDGES.map((e) => label(e, "edge"));
const o = label(ORIGIN, "origin");
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif" font-size="17">
<path d="${path({ type: "Sphere" })}" fill="#f4f3f1"/>
<path d="${path(land)}" fill="#d9d7d2"/>
<defs><linearGradient id="poles" x1="0" y1="0" x2="0" y2="1">
<stop offset="0" stop-color="#fff" stop-opacity="0.5"/>
<stop offset="0.22" stop-color="#fff" stop-opacity="0"/>
<stop offset="0.78" stop-color="#fff" stop-opacity="0"/>
<stop offset="1" stop-color="#fff" stop-opacity="0.5"/>
</linearGradient></defs>
<path d="${path({ type: "Sphere" })}" fill="url(#poles)"/>
<g fill="#111" stroke="#fff" stroke-width="1">
${dots.map((d) => `<circle cx="${d.x}" cy="${d.y}" r="3.25"/>`).join("\n")}
</g>
<rect x="${o.x - 3.25}" y="${o.y - 3.25}" width="6.5" height="6.5" fill="#111" stroke="#fff" stroke-width="1"/>
<g fill="#111">
${dots
  .concat([o])
  .map(
    (d) =>
      `<text x="${d.tx}" y="${d.ty}" text-anchor="${d.anchor}">${d.n}</text>`
  )
  .join("\n")}
</g>
</svg>
`;
fs.writeFileSync(out, svg);
