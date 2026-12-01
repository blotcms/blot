// The macserver tells Blot with each request how many of the blog's changes
// it has still to send, counting that one (x-blot-pending), so a big copy,
// which reaches Blot one request at a time, shows "x of y" from its first
// file and ends with its last. pathOrder.js keeps the count.
const path = require("path");
const { pathToFileURL } = require("url");

const load = (file) =>
  import(pathToFileURL(path.join(__dirname, "../macserver", file)).href);

describe("macserver pending header", function () {
  let pathOrder;
  let blogID;

  beforeAll(async function () {
    pathOrder = await load("pathOrder.js");
  });

  beforeEach(function () {
    blogID = "blog_pending_" + Date.now() + "_" + Math.random();
  });

  const pending = (turn) => pathOrder.pendingHeader(turn)["x-blot-pending"];

  it("counts the request being sent and those not yet sent", function () {
    const turns = ["/a", "/b", "/c"].map((p) => pathOrder.takeTurn(blogID, p));

    expect(pending(turns[0])).toBe("3");
    // A turn which has sent its request and is reading the answer is done
    // with, as far as Blot is concerned
    expect(pending(turns[1])).toBe("2");
    turns[0].done();
    expect(pending(turns[2])).toBe("1");

    turns[1].done();
    turns[2].done();
    expect(pathOrder.unsentTurns(blogID)).toBe(0);
    expect(pathOrder.pendingTurns(blogID)).toBe(0);
  });

  it("counts a retry of a request as the one still to send", function () {
    const first = pathOrder.takeTurn(blogID, "/a");
    const second = pathOrder.takeTurn(blogID, "/b");

    expect(pending(first)).toBe("2");
    expect(pending(first)).toBe("2");

    first.done();
    expect(pending(second)).toBe("1");
    second.done();
  });

  it("stops counting a change which ends without a request", function () {
    const skipped = pathOrder.takeTurn(blogID, "/unchanged");
    const sent = pathOrder.takeTurn(blogID, "/changed");

    skipped.done();
    expect(pending(sent)).toBe("1");
    sent.done();
  });

  it("leaves out changes likely to send nothing until they do", function () {
    const upload = pathOrder.takeTurn(blogID, "/post.md");
    // The same file reported again (the watcher and a folder's walk)
    const again = pathOrder.takeTurn(blogID, "/post.md");
    // A file evicted by iCloud, which the upload skips
    const evicted = pathOrder.takeTurn(blogID, "/photo.jpg", {
      likelyUnchanged: true,
    });

    expect(pending(upload)).toBe("1");
    upload.done();
    evicted.done();

    // It did have something to send after all
    expect(pending(again)).toBe("1");
    again.done();
    expect(pathOrder.unsentTurns(blogID)).toBe(0);
  });

  it("counts what a walk will push before it reaches it", function () {
    const reservation = pathOrder.reserve(blogID, 3);

    const first = pathOrder.takeTurn(blogID, "/folder/1", { reservation });
    expect(pending(first)).toBe("3");

    const second = pathOrder.takeTurn(blogID, "/folder/2", { reservation });
    first.done();
    expect(pending(second)).toBe("2");

    // The walk found one file fewer than it counted
    reservation.release();
    second.done();
    expect(pathOrder.unsentTurns(blogID)).toBe(0);

    // Released once: taking more changes nothing
    reservation.take();
    reservation.release();
    expect(pathOrder.unsentTurns(blogID)).toBe(0);
  });

  it("sends nothing without a turn", function () {
    expect(pathOrder.pendingHeader(undefined)).toEqual({});
  });
});
