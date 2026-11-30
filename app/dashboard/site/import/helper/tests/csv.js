describe("import CSV parser", function () {
  const parseCSV = require("../csv");

  it("reads quoted commas, quotes, line breaks, CRLF and a byte order mark", function () {
    const rows = parseCSV(
      '﻿id,title,body\r\n1,"Hello, world","She said ""hi""\nand left"\r\n\r\n2,Plain,\n'
    );
    expect(rows).toEqual([
      { id: "1", title: "Hello, world", body: 'She said "hi"\nand left' },
      { id: "2", title: "Plain", body: "" },
    ]);
  });

  it("fills in missing cells and ignores a file without rows", function () {
    expect(parseCSV("a,b,c\n1")).toEqual([{ a: "1", b: "", c: "" }]);
    expect(parseCSV("")).toEqual([]);
    expect(parseCSV("a,b")).toEqual([]);
  });
});
