describe("uploads for importers", function () {
  const imports = require("export/imports");

  it("refuses a file over the importer limit before starting an upload", async function () {
    const error = await imports
      .begin(
        "user",
        { name: "big.zip", size: imports.IMPORTER_MAX_SIZE + 1 },
        { maxSize: imports.IMPORTER_MAX_SIZE }
      )
      .then(
        () => null,
        (err) => err
      );

    expect(error instanceof imports.ImportError).toBe(true);
    expect(error.message).toContain("5 GB");
  });

  it("keeps the restore's own limit above the importers'", function () {
    expect(imports.MAX_SIZE).toBeGreaterThan(imports.IMPORTER_MAX_SIZE);
    expect(imports.IMPORTER_MAX_FILES).toBe(20);
  });
});
