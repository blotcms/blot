// Draws the map on the Hosting guide (app/views/how/configure/hosting.html):
// our servers in Oregon and the CDN's edge servers, drawn in lines on
// Tobler’s hyperelliptical projection, written to app/views/images/configure/hosting-map.svg.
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
// Lines only, in the folder logo’s hue at the link blue’s lightness (#0098de): the meridians and parallels
// every 10°, the coastlines and the globe's edge at falling opacities,
// and the places at full strength, on white.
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
      ? [x - 7, y + 5, "end"]
      : side === "bl"
        ? [x + 4, y + 17, "end"]
        : side === "b"
          ? [x, y + 17, "middle"]
          : [x + 7, y + 5, "start"];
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
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif" font-size="13" font-weight="500" letter-spacing="0.06em">
<g fill="none" stroke="#0098de" stroke-width="1" stroke-linejoin="round">
<path d="${path(geo.geoGraticule10())}" stroke-opacity="0.08"/>
<path d="${path(land)}" stroke-opacity="0.3"/>
<path d="${path({ type: "Sphere" })}" stroke-opacity="0.3"/>
</g>
<g fill="#0098de" stroke="#fff" stroke-width="1">
${dots.map((d) => `<circle cx="${d.x}" cy="${d.y}" r="2.75"/>`).join("\n")}
</g>
<rect x="${o.x - 2.75}" y="${o.y - 2.75}" width="5.5" height="5.5" fill="#0098de" stroke="#fff" stroke-width="1"/>
<g fill="#0098de">
${dots
  .concat([o])
  .map(
    (d) =>
      `<text x="${d.tx}" y="${d.ty}" text-anchor="${d.anchor}">${d.n.toUpperCase()}</text>`
  )
  .join("\n")}
</g>
</svg>
`;
fs.writeFileSync(out, svg);
