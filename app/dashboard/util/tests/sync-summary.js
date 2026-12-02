const syncSummary = require("../sync-summary");

describe("sync summary", function () {
  const blog = (message) => ({
    client: "dropbox",
    status: { message, datestamp: Date.now() },
  });

  it("shows a file's name alone", function () {
    const summary = syncSummary(
      blog("Removing /[References]/[Words]/passeggiata - Wikipedia.webloc")
    );
    expect(summary.state).toBe("syncing");
    expect(summary.text || summary.label).toBe(
      "Removing passeggiata - Wikipedia.webloc"
    );
  });

  it("counts a transfer with a total and fills the ring", function () {
    const summary = syncSummary(blog("Downloading /Essays/a.md"), {
      phase: "syncing",
      done: 1234,
      total: 3177,
    });
    expect(summary.state).toBe("syncing");
    expect(summary.text).toBe("Syncing");
    expect(summary.label).toBe("Syncing 1,234 of 3,177");
    expect(summary.title).toBe("Downloading /Essays/a.md");
    expect(summary.count).toBe("1,234 of 3,177");
    expect(summary.progress).toBe(39);
  });

  it("counts a transfer without a total and shows no ring", function () {
    const summary = syncSummary(blog("Saving /a.md"), {
      phase: "syncing",
      done: 37,
    });
    expect(summary.count).toBe("37 so far");
    expect(summary.progress).toBeUndefined();
  });

  it("says what is happening while counted, between slices too", function () {
    expect(
      syncSummary(blog("Synced"), { phase: "building", done: 5, total: 50 })
        .text
    ).toBe("Building");
    expect(
      syncSummary(blog("Synced"), { phase: "syncing", done: 5, total: 50 }).text
    ).toBe("Syncing");
  });

  it("goes back to the message once the progress ends", function () {
    expect(syncSummary(blog("Synced"), null).state).toBe("synced");
  });

  it("keeps an error or health issue over progress", function () {
    const progress = { phase: "building", done: 1, total: 50 };
    expect(syncSummary(blog("Error: x"), progress).state).toBe("error");
    expect(
      syncSummary(
        { ...blog("Synced"), healthIssue: { label: "Disconnected" } },
        progress
      ).label
    ).toBe("Disconnected");
  });

  it("still reads a counted message", function () {
    const summary = syncSummary(blog("(3/120) Rebuilding /Essays/x.md"));
    expect(summary.text).toBe("Rebuilding");
    expect(summary.count).toBe("3 of 120");
    expect(summary.progress).toBe(3);
  });
});
