// Parses CSV text (RFC 4180: quoted fields may hold commas, quotes as "" and
// line breaks; rows end in \n or \r\n) into an array of objects keyed by the
// header row. One pass over the characters, so the time is linear in the size.
module.exports = function parseCSV(text) {
  text = String(text || "").replace(/^\uFEFF/, "");

  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];

    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"' && field === "") {
      quoted = true;
    } else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += c;
    }
  }

  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }

  const header = (rows.shift() || []).map((name) => name.trim());

  return rows
    .filter((cells) => cells.some((cell) => cell !== ""))
    .map((cells) => {
      const record = {};
      header.forEach((name, i) => {
        record[name] = cells[i] === undefined ? "" : cells[i];
      });
      return record;
    });
};
