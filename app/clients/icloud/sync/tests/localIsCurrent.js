const localIsCurrent = require("../util/localIsCurrent");

describe("icloud localIsCurrent", function () {
  const startedAt = Date.parse("2026-12-18T12:00:00.000Z");
  const written = Date.parse("2026-12-18T11:00:00.000Z");
  const local = (props) =>
    Object.assign({ isDirectory: false, size: 3, modified: written }, props);
  const remote = (props) =>
    Object.assign(
      { isDirectory: false, size: 3, modifiedTime: "2026-12-18T10:00:00.000Z" },
      props
    );

  it("keeps a copy of the same size written after the file last changed", function () {
    expect(localIsCurrent(local(), remote(), startedAt)).toBe(true);
  });

  it("brings in a file Blot has no copy of, or a directory in its place", function () {
    expect(localIsCurrent(undefined, remote(), startedAt)).toBe(false);
    expect(
      localIsCurrent(local({ isDirectory: true }), remote(), startedAt)
    ).toBe(false);
  });

  it("brings in a file whose size changed", function () {
    expect(localIsCurrent(local(), remote({ size: 4 }), startedAt)).toBe(false);
  });

  it("brings in an edit that kept the size, made after Blot wrote its copy", function () {
    const edited = remote({ modifiedTime: "2026-12-18T11:30:00.000Z" });
    expect(localIsCurrent(local(), edited, startedAt)).toBe(false);
  });

  it("brings in an edit a millisecond after Blot wrote its copy", function () {
    const edited = remote({
      modifiedTime: new Date(written + 1).toISOString(),
    });
    expect(localIsCurrent(local(), edited, startedAt)).toBe(false);
  });

  it("keeps a file Blot wrote to iCloud, which gets the copy's time cut to the millisecond", function () {
    const copy = local({ modified: written + 0.75 });
    const uploaded = remote({ modifiedTime: new Date(written).toISOString() });
    expect(localIsCurrent(copy, uploaded, startedAt)).toBe(true);
  });

  it("goes by size alone for a time after the walk began", function () {
    const ahead = remote({
      modifiedTime: new Date(startedAt + 1).toISOString(),
    });
    expect(localIsCurrent(local(), ahead, startedAt)).toBe(true);
    expect(localIsCurrent(local(), remote({ size: 4 }), startedAt)).toBe(false);
  });

  it("goes by size alone without both times", function () {
    expect(
      localIsCurrent(local({ modified: undefined }), remote(), startedAt)
    ).toBe(true);
    expect(
      localIsCurrent(local(), remote({ modifiedTime: undefined }), startedAt)
    ).toBe(true);
    expect(
      localIsCurrent(local(), remote({ modifiedTime: "garbage" }), startedAt)
    ).toBe(true);
  });

  it("brings in an empty file over a placeholder of the same size", function () {
    const placeholder = local({ size: 0, placeholder: true });
    expect(localIsCurrent(placeholder, remote({ size: 0 }), startedAt)).toBe(
      false
    );
    expect(
      localIsCurrent(local({ size: 0 }), remote({ size: 0 }), startedAt)
    ).toBe(true);
  });
});
