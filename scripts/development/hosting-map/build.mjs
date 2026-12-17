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
// [name, lon, lat, label side, side on narrow screens]
const EDGES = [
  ["Los Angeles", -118.24, 34.05, "l", "bl2"],
  ["Dallas", -96.8, 32.78, "bl", "rt"],
  ["Chicago", -87.63, 41.88, "r", "t"],
  ["Miami", -80.19, 25.76, "r", "b"],
  ["São Paulo", -46.63, -23.55, "r"],
  ["Paris", 2.35, 48.86, "l", "tl"],
  ["Frankfurt", 8.68, 50.11, "r"],
  ["Singapore", 103.82, 1.35, "r", "bl"],
  ["Hong Kong", 114.17, 22.32, "r", "l"],
  ["Tokyo", 139.69, 35.68, "r", "t"],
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
// Where a label sits beside its dot, in ems so it keeps its place as the
// label grows on narrow screens: [dx, dy, anchor]. "bl2" is "bl" over two
// lines, for a long name near the map's edge.
const SIDES = {
  l: ["-0.7em", "0.38em", "end"],
  r: ["0.7em", "0.38em", "start"],
  bl: ["0.3em", "1.4em", "end"],
  b: ["0", "1.4em", "middle"],
  t: ["0", "-0.7em", "middle"],
  rt: ["0.7em", "0.1em", "start"],
  tl: ["-0.3em", "-0.7em", "end"],
};
const text = (x, y, n, side, cls) => {
  const c = cls ? ` class="${cls}"` : "";
  if (side === "bl2") {
    const [first, ...rest] = n.toUpperCase().split(" ");
    return `<text x="${x}" y="${y}" text-anchor="end"${c}><tspan x="${x}" dx="0.3em" dy="1.4em">${first}</tspan><tspan x="${x}" dx="0.3em" dy="1.1em">${rest.join(" ")}</tspan></text>`;
  }
  const [dx, dy, anchor] = SIDES[side];
  return `<text x="${x}" y="${y}" dx="${dx}" dy="${dy}" text-anchor="${anchor}"${c}>${n.toUpperCase()}</text>`;
};
// A place's dot and its label, with a second placement for narrow screens
// where its usual one would run into a neighbour or off the map
const label = ([n, lon, lat, side, narrow]) => {
  const [px, py] = projection([lon, lat]);
  const x = r(px);
  const y = r(py);
  return {
    x,
    y,
    text: narrow
      ? text(x, y, n, side, "wide") + "\n" + text(x, y, n, narrow, "narrow")
      : text(x, y, n, side),
  };
};
const dots = EDGES.map((e) => label(e));
const o = label(ORIGIN);
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif" font-weight="500" letter-spacing="0.06em">
<style>
/* The map shrinks with the page, so its labels and dots grow as it does
   to stay readable: a media query in an SVG shown as an image measures the
   image. Sizes are in the map's own units, 960 across */
text { font-size: 13px; }
circle { r: 2.75px; }
@media (max-width: 719px) { text { font-size: 17px; } circle { r: 3.5px; } rect { transform: scale(1.27); } }
.narrow { display: none; }
@media (max-width: 559px) { text { font-size: 22px; } circle { r: 4.5px; } rect { transform: scale(1.64); } .wide { display: none; } .narrow { display: inline; } }
</style>
<g fill="none" stroke="#0098de" stroke-width="1" stroke-linejoin="round">
<path d="${path(geo.geoGraticule10())}" stroke-opacity="0.08"/>
<path d="${path(land)}" stroke-opacity="0.3"/>
<path d="${path({ type: "Sphere" })}" stroke-opacity="0.3"/>
</g>
<g fill="#0098de" stroke="#fff" stroke-width="1">
${dots.map((d) => `<circle cx="${d.x}" cy="${d.y}" r="2.75"/>`).join("\n")}
</g>
<g transform="translate(${o.x} ${o.y})"><rect x="-2.75" y="-2.75" width="5.5" height="5.5" fill="#0098de" stroke="#fff" stroke-width="1" vector-effect="non-scaling-stroke"/></g>
<g fill="#0098de">
${dots
  .concat([o])
  .map((d) => d.text)
  .join("\n")}
</g>
</svg>
`;
fs.writeFileSync(out, svg);

// The map on phones, in its own file that the page picks with a media
// query (<picture> in hosting.html). Its labels are larger, about 14px on a
// 375px screen, too large to sit beside dots this close, so each has its
// own place: [name, x, y, anchor, lines], in the map's units. Dallas, boxed
// in by Los Angeles, Chicago and Miami, sits below with a line to its dot
const NARROW_SIZE = 40;
const NARROW = {
  Oregon: [196, 70, "end"],
  "Los Angeles": [14, 150, "start", ["LOS", "ANGELES"]],
  Dallas: [240, 235, "middle"],
  Chicago: [262, 76, "start"],
  Miami: [290, 166, "start"],
  "São Paulo": [375, 337, "start"],
  Paris: [472, 120, "end"],
  Frankfurt: [505, 55, "start"],
  Singapore: [740, 251, "end"],
  "Hong Kong": [760, 179, "end"],
  Tokyo: [821, 100, "middle"],
};
const narrowText = (n) => {
  const [x, y, anchor, lines] = NARROW[n];
  if (!lines)
    return `<text x="${x}" y="${y}" text-anchor="${anchor}">${n.toUpperCase()}</text>`;
  return `<text x="${x}" y="${y}" text-anchor="${anchor}">${lines
    .map((l, i) => `<tspan x="${x}" dy="${i ? "1em" : 0}">${l}</tspan>`)
    .join("")}</text>`;
};
const dallas = dots[EDGES.findIndex(([n]) => n === "Dallas")];
const narrow = svg
  .replace(
    /<style>[\s\S]*?<\/style>/,
    `<style>\ntext { font-size: ${NARROW_SIZE}px; }\n</style>`
  )
  .replace(/r="2\.75"\/>/g, 'r="6.5"/>')
  .replace(
    '<rect x="-2.75" y="-2.75" width="5.5" height="5.5"',
    '<rect x="-6.5" y="-6.5" width="13" height="13"'
  )
  .replace(
    /<g fill="#0098de">\n[\s\S]*?<\/g>\n<\/svg>/,
    `<path d="M${dallas.x} ${r(dallas.y + 9)}V${r(NARROW.Dallas[1] - NARROW_SIZE * 0.85)}" stroke="#0098de" stroke-width="1.5"/>
<g fill="#0098de">
${Object.keys(NARROW).map(narrowText).join("\n")}
</g>
</svg>`
  );
fs.writeFileSync(out.replace(/\.svg$/, "-narrow.svg"), narrow);
