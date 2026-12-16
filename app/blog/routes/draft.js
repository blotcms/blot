const { getEntry } = require("../lib/models");
const attachAdjacent = require("../lib/attachAdjacent");
const drafts = require("../../sync/update/drafts");
const redisSubscriber = require("../../helper/redisSubscriber");
const drain = require("../../helper/drain");

// (node:73631) TimeoutOverflowWarning: 1.7976931348623157e+308 does not fit into a 32-bit signed integer.
// Timer duration was truncated to 2147483647.
const MAX_TIMEOUT = 2147483647;

// Preview vhosts use reverse-proxy-preview.conf (proxy_read_timeout 15s).
// Live blog hosts send /draft/stream/ through reverse-proxy-sse.conf (24h),
// but a draft opened on a preview-* host still needs this keepalive.
const HEARTBEAT_INTERVAL_MS = 10 * 1000;

function endResponse(res) {
  try {
    if (!res.destroyed && !res.writableEnded) res.end();
  } catch (e) {}
}

// Resolves to { html, bodyHTML } for the draft's page, or to undefined once
// it has handed the request on to next (or ended the stream) because there is
// no draft or it could not be rendered
async function renderDraft(req, res, next, filePath) {
  const blog = req.blog;
  const blogID = blog.id;

  const entry = await getEntry(blogID, filePath);
  if (!entry || !entry.draft || entry.deleted) {
    // The stream route has already sent SSE headers; don't hand a 404
    // to Express error middleware on a live event-stream.
    if (res.headersSent) {
      endResponse(res);
      return;
    }
    return next();
  }

  await attachAdjacent(blogID, entry);
  res.locals.entry = entry;

  function renderNext(err) {
    if (res.headersSent) {
      endResponse(res);
    } else {
      next(err);
    }
  }

  let output;

  try {
    output = await res.renderViewToString("entry.html");
  } catch (err) {
    return renderNext(err);
  }

  if (output === null) return renderNext();

  return drafts.injectScript(output, filePath);
}

function createRenderQueue({ render, isClosed }) {
  let rendering = false;
  let renderPending = false;

  async function drain() {
    if (rendering || isClosed()) return;
    rendering = true;
    try {
      do {
        renderPending = false;
        if (isClosed()) break;
        await render();
      } while (renderPending && !isClosed());
    } catch (err) {
      // Keep draining if a render failed after a later notify().
    } finally {
      rendering = false;
      if (renderPending && !isClosed()) void drain();
    }
  }

  return {
    notify: function () {
      if (isClosed()) return;
      renderPending = true;
      void drain();
    },
    clear: function () {
      renderPending = false;
    },
  };
}

module.exports = function register(blog) {
  blog.get(drafts.streamRoute, async function (req, res, next) {
    const blogID = req.blog.id;
    const filePath = drafts.getPath(req.url, drafts.streamRoute);
    let closed = false;

    req.socket.setTimeout(MAX_TIMEOUT);

    res.writeHead(200, {
      // This header tells NGINX to NOT
      // buffer the response. Otherwise
      // the messages don't make it to the client.
      // A similar problem to the one caused
      // by the compression middleware a few lines down.
      "X-Accel-Buffering": "no",
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });

    res.write("\n");

    const channel = "blog:" + blogID + ":draft:" + filePath;

    function responseIsClosed() {
      return closed || res.destroyed || res.writableEnded;
    }

    const heartbeat = setInterval(function () {
      if (responseIsClosed()) return;
      try {
        res.write(": heartbeat\n\n");
      } catch (e) {}
    }, HEARTBEAT_INTERVAL_MS);

    const renderQueue = createRenderQueue({
      isClosed: responseIsClosed,
      render: async function () {
        if (responseIsClosed()) return;
        const draft = await renderDraft(req, res, next, filePath);
        if (!draft || responseIsClosed()) return;
        try {
          res.write("\n");
          res.write("data: " + JSON.stringify(draft.bodyHTML.trim()) + "\n\n");
          res.flushHeaders();
        } catch (e) {}
      },
    });

    const subscription = redisSubscriber({
      channel,
      onMessage: function () {
        renderQueue.notify();
      },
      onError: function (err) {
        console.log("Redis Error: " + err);
      },
    });

    // EventSource clients reconnect, and nginx routes them to another container
    const offDrain = drain.onStart(function () {
      endResponse(res);
    });

    function cleanup() {
      if (closed) return;
      offDrain();
      closed = true;
      clearInterval(heartbeat);
      renderQueue.clear();
      req.removeListener("close", cleanup);
      req.removeListener("aborted", cleanup);
      res.removeListener("close", cleanup);
      void Promise.resolve(subscription.cleanup()).catch(function (err) {
        console.log("Redis Error: " + err);
      });
    }

    void subscription.setupPromise.catch(function () {
      cleanup();
      endResponse(res);
    });

    req.on("close", cleanup);
    req.on("aborted", cleanup);
    res.on("close", cleanup);
  });

  blog.get(drafts.viewRoute, async function (req, res, next) {
    const filePath = drafts.getPath(req.url, drafts.viewRoute);

    // Asks search engines not to index drafts
    res.set("X-Robots-Tag", "noindex");
    res.set("Cache-Control", "no-cache");

    let draft;

    try {
      draft = await renderDraft(req, res, next, filePath);
    } catch (err) {
      return next(err);
    }

    if (!draft) return;

    // Remove the frame protection headers added by the server
    // middleware. They prevent Firefox from rendering the iframe
    // used in the preview file.
    res.removeHeader("X-Frame-Options");
    res.removeHeader("Content-Security-Policy");

    res.send(draft.html);
  });
};

module.exports.createRenderQueue = createRenderQueue;
module.exports.HEARTBEAT_INTERVAL_MS = HEARTBEAT_INTERVAL_MS;
