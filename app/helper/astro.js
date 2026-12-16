// by Salvatore Ruiu Irgoli-Sardegna (Italy) ottobre 2010.
// calcola la data degli equinozi e dei solstizi per l'anno indicato nel parametro.
module.exports = function (anno) {
  const Y = anno;
  const y1 = Y / 1000;

  const jd1 =
    1721139.2855 +
    365.2421376 * Y +
    0.067919 * y1 * y1 -
    0.0027879 * y1 * y1 * y1; //  EQUINOZIO DI MARZO

  const jd2 =
    1721233.2486 +
    365.2417284 * Y -
    0.053018 * y1 * y1 +
    0.009332 * y1 * y1 * y1; //  SOLSTIZIO DI GIUGNO

  const jd3 =
    1721325.6978 +
    365.2425055 * Y -
    0.126689 * y1 * y1 +
    0.0019401 * y1 * y1 * y1; //  EQUINOZIO DI SETTEMBRE

  const jd4 =
    1721414.392 +
    365.2428898 * Y -
    0.010965 * y1 * y1 -
    0.0084885 * y1 * y1 * y1; //  SOLSTIZIO DI DICEMBRE

  return [
    { season: "spring", date: julianIntToDate(jd1) },
    { season: "summer", date: julianIntToDate(jd2) },
    { season: "autumn", date: julianIntToDate(jd3) },
    { season: "winter", date: julianIntToDate(jd4) },
  ];
};

function julianIntToDate(JD) {
  const y = 4716;
  const v = 3;
  const j = 1401;
  const u = 5;
  const m = 2;
  const s = 153;
  const n = 12;
  const w = 2;
  const r = 4;
  const B = 274277;
  const p = 1461;
  const C = -38;
  const f =
    JD + j + Math.floor((Math.floor((4 * JD + B) / 146097) * 3) / 4) + C;
  const e = r * f + v;
  const g = Math.floor((e % p) / r);
  const h = u * g + w;
  const D = Math.floor((h % s) / u) + 1;
  const M = ((Math.floor(h / s) + m) % n) + 1;
  const Y = Math.floor(e / p) - y + Math.floor((n + m - M) / n);
  return new Date(Y, M - 1, D).valueOf();
}
