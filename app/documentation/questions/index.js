const Express = require("express");
const { isRedisUnavailableError } = require("../../helper/redisUnavailable");
const Email = require("../../helper/email");
const cookieParser = require("cookie-parser");

const lookup = (tag) =>
  map[tag] || (tag[0].toUpperCase() + tag.slice(1)).replace(/-/g, " ");

const map = {
  "json-feed": "JSON Feed",
};

// A tag's link and label for the views. Tags are free text, so the link
// encodes it.
const tagLink = (tag) => ({ tag, slug: encodeURIComponent(tag) });

// The tags in a submitted form, a comma-separated list. Quotes, angle
// brackets and control characters are dropped, since tags are printed in
// links and attributes.
const parseTags = (input) =>
  []
    .concat(input || [])
    .join(",")
    .split(",")
    // eslint-disable-next-line no-control-regex -- control characters are what it strips
    .map((tag) => tag.replace(/[<>"\u0000-\u001F\u007F]/g, "").trim())
    .filter((tag) => tag.length > 0);

// Text for a CDATA section, which "]]>" would otherwise end
const cdata = (text) => String(text || "").replace(/]]>/g, "]]]]><![CDATA[>");

const Questions = new Express.Router();
const moment = require("moment");

const {
  tags,
  create,
  update,
  list,
  get,
  search,
  drop,
} = require("../../models/question");
const render = require("./render");
const Paginator = require("./paginator");
const config = require("../../config");
const flush = require("../tools/flush-cache");
const client = require("../../models/client");

// Only the maintainer may delete a question. Anyone signed in may edit one,
// and blanking it was once the only way to remove it.
const isMaintainer = (req) =>
  !!(req.session && req.session.uid && req.session.uid === config.admin.uid);

// Each question emails the maintainer, so one address, and one account,
// may post this many per hour. The POST is not cached by the proxy
// (/questions/ask in proxy/config/blot-site.conf), so a refusal is not
// shown to anyone else.
const ASK_LIMIT = 5;
const ASK_WINDOW = 60 * 60; // 1 hour in seconds

async function mayAsk(key) {
  const [, count] = await client
    .multi()
    .set(key, "0", { NX: true, EX: ASK_WINDOW })
    .incr(key)
    .exec();
  return Number(count) <= ASK_LIMIT;
}

Questions.use(
  ["/ask", "/:id"],
  require("../../dashboard/util/session"),
  require("../../dashboard/util/parse"),
  cookieParser(),
  require("../../dashboard/util/csrf"),
  // These routes trust session.uid without loading the user, so a session
  // ended by a password change or the like is signed out here too
  async function (req, res, next) {
    try {
      if (await require("../../models/user").sessionEnded(req.session))
        req.session.uid = null;
    } catch (err) {
      return next(err);
    }
    next();
  }
);

Questions.get("/search", async (req, res, next) => {
  try {
    const query = req.query.query;

    if (query) {
      res.locals.questions = await search({ query });
      res.locals.oneQuestion = res.locals.questions.length === 1;
      res.locals.query = query;
    } else {
      res.locals.questions = [];
    }
  } catch (e) {
    // A cached empty result would outlive the outage, so surface it as a 503
    if (isRedisUnavailableError(e)) return next(e);
    res.locals.questions = [];
  }

  // don't cache, and not a page for search engines
  res.set("Cache-control", "private");
  res.locals.noindex = true;
  res.render("questions/search");
});

Questions.use(async (req, res, next) => {
  try {
    const result = await tags();
    res.locals.popular_tags = result.tags;
    next();
  } catch (err) {
    next(err);
  }
});

Questions.use(function (req, res, next) {
  res.locals.base = "/questions";
  res.locals["show-question-sidebar"] = true;
  res.locals["hide-on-this-page"] = true;
  // The rest of these pages should not be cached
  next();
});

Questions.get("/feed.rss", async function (req, res, next) {
  try {
    res.locals.url = config.protocol + config.host;
    res.locals.title = "Questions";
    const { questions } = await list({ sort: "by_created" });

    res.locals.topics = questions;

    // We preview one line of the topic body on the question index page
    res.locals.topics.forEach(function (topic) {
      const { body, summary } = render(topic.body);
      topic.summary = summary;
      // Both sit in CDATA sections in the feed
      topic.title = cdata(topic.title);
      topic.body = cdata(body);
      topic.url = res.locals.url + "/questions/" + topic.id;
      topic.author = "Anonymous";
      topic.date = moment(new Date(parseInt(topic.created_at))).format(
        "ddd, DD MMM YYYY HH:mm:ss ZZ"
      );
    });

    const template = await require("fs-extra").readFile(
      req.app.get("views") + "/questions/_feed.rss",
      "utf-8"
    );
    const result = require("mustache").render(template, res.locals);

    res.set("Content-type", "text/xml;charset=UTF-8");
    res.set("Pragma", "public");
    res.set("Cache-control", "private");
    res.set("Expires", "-1");

    res.send(result);
  } catch (err) {
    next(err);
  }
});

// Handle topic listing
// Topics are sorted by datetime of last reply, then by topic creation date
Questions.get(["/", "/page-:page"], async function (req, res, next) {
  try {
    const page = req.params.page ? parseInt(req.params.page) : 1;

    if (!Number.isInteger(page)) {
      return next();
    }

    const { questions, stats } = await list({ page, page_size: 20 });

    // A page past the last is missing, not empty
    if (page > 1 && !questions.length) return next();

    res.locals.topics = questions;

    // We preview one line of the topic body on the question index page
    res.locals.topics.forEach(function (topic) {
      const { body, summary } = render(topic.body);
      topic.body = body;
      topic.summary = summary;
      topic.singular = topic.number_of_replies === 1;

      topic.tags = topic.tags.map(tagLink);
    });

    res.locals.title = page > 1 ? `Questions, page ${page}` : "Questions";
    res.locals.paginator = Paginator(
      page,
      stats.page_size,
      stats.total,
      "/questions"
    );

    res.render("questions");
  } catch (err) {
    next(err);
  }
});

// Topics are sorted by datetime of last reply, then by topic creation date
Questions.get(
  ["/replies", "/replies/page-:page"],
  async function (req, res, next) {
    try {
      const page = req.params.page ? parseInt(req.params.page) : 1;

      if (!Number.isInteger(page)) {
        return next();
      }

      const { questions, stats } = await list({
        page,
        page_size: 20,
        sort: "by_number_of_replies",
      });

      if (page > 1 && !questions.length) return next();

      res.locals.breadcrumbs = res.locals.breadcrumbs.slice(0, 1);
      res.locals.hidebreadcrumbs = true;

      res.locals.topics = questions;

      // We preview one line of the topic body on the question index page
      res.locals.topics.forEach(function (topic) {
        const { body, summary } = render(topic.body);
        topic.body = body;
        topic.summary = summary;
        topic.singular = topic.number_of_replies === 1;

        topic.tags = topic.tags.map(tagLink);
      });

      res.locals.title =
        "Most answered questions" + (page > 1 ? `, page ${page}` : "");
      res.locals.paginator = Paginator(
        page,
        stats.page_size,
        stats.total,
        "/questions/replies"
      );

      res.render("questions");
    } catch (err) {
      next(err);
    }
  }
);

Questions.route(["/tags", "/tags/page-:page"]).get(
  async function (req, res, next) {
    try {
      const page = req.params.page ? parseInt(req.params.page) : 1;

      if (page && !Number.isInteger(page)) {
        return next();
      }

      const result = await tags({ page });

      if (page > 1 && !result.tags.length) return next();

      res.locals.title = "Question tags" + (page > 1 ? `, page ${page}` : "");
      res.locals.tags = result.tags.map((tag) => ({
        ...tag,
        slug: encodeURIComponent(tag.tag),
        singular: tag.count === 1,
      }));
      res.locals.paginator = Paginator(
        page,
        result.stats.page_size,
        result.stats.total,
        "/questions/tags"
      );
      res.render("questions/tags");
    } catch (err) {
      next(err);
    }
  }
);

// Handle topic viewing and creation
Questions.route("/ask")
  .get(function (req, res) {
    res.locals.authenticated = req.session && req.session.uid;
    res.render("questions/ask");
  })
  .post(async (req, res, next) => {
    try {
      const author = req.session.uid;
      const allowed =
        (await mayAsk("questions:throttle:ip:" + req.ip)) &&
        (!author || (await mayAsk("questions:throttle:user:" + author)));
      if (!allowed) {
        const err = new Error(
          "You have asked a lot of questions. Please try again in an hour."
        );
        err.status = 429;
        return next(err);
      }
      const title = req.body.title;
      const tags = parseTags(req.body.tags);
      const body = req.body.body;
      const email = req.body.email;
      // Disallow empty title or body.
      // TODO: show error message, do not lose form data
      if (title.trim().length === 0 || body.trim().length === 0)
        return next(new Error("Title and body must be set"));
      else {
        // if the user is not logged in, send an email to the admin
        // to manually post the question
        if (!req.session || !req.session.uid) {
          const questionURL =
            config.protocol +
            config.host +
            "/sites/log-in?then=" +
            encodeURIComponent(
              "/questions/ask?title=" +
                encodeURIComponent(title) +
                "&body=" +
                encodeURIComponent(body)
            );
          Email.QUESTION(null, {
            title,
            body,
            questionURL,
            email,
            replyTo: email,
          });
          res.send("OK");
        } else {
          const { id } = await create({ author, title, body, tags });
          const questionURL =
            config.protocol + config.host + "/questions/" + id;
          Email.QUESTION_PUBLISHED(author, { title, body, questionURL });
          flush();
          res.redirect("/questions/" + id);
        }
      }
    } catch (err) {
      next(err);
    }
  });

// Handle new reply to topic
Questions.route("/:id/new").post(async (req, res, next) => {
  try {
    if (!req.session || !req.session.uid)
      return res.redirect(`/log-in?then=/questions/${req.params.id}/new`);
    const author = req.session.uid;
    const body = req.body.body;
    if (body.trim().length === 0) res.redirect("/questions/" + req.params.id);
    else {
      await create({ author, body, parent: req.params.id });
      const question = await get(req.params.id);
      if (question) {
        const questionURL =
          config.protocol + config.host + "/questions/" + req.params.id;
        Email.QUESTION_REPLY_PUBLISHED(null, {
          title: question.title,
          body,
          questionURL,
        });
      }
      flush();
      res.redirect("/questions/" + req.params.id);
    }
  } catch (err) {
    next(err);
  }
});

Questions.route("/:id/edit")
  .get(async (req, res, next) => {
    try {
      const id = req.params.id;
      if (!req.session || !req.session.uid) {
        req.log("Redirecting to login", id);
        return res.redirect(`/log-in?then=/questions`);
      }

      req.log("Retrieving question", id);
      res.locals.topic = await get(id);
      req.log("Retrieved question", id);
      res.locals.canDelete =
        isMaintainer(req) && !!res.locals.topic && !res.locals.topic.parent;
      res.render("questions/edit");
    } catch (err) {
      next(err);
    }
  })
  .post(async (req, res, next) => {
    try {
      const id = req.params.id;

      if (!req.session || !req.session.uid)
        return res.redirect(`/log-in?then=/questions/${id}/edit`);

      // The Delete button posts here: a POST to the question's own address
      // would meet the proxy's cache (proxy/config/blot-site.conf)
      if (req.body.delete) {
        if (!isMaintainer(req)) return res.status(403).send("Forbidden");
        await drop(id);
        flush();
        return res.redirect("/questions");
      }

      const title = req.body.title || "";
      const body = req.body.body;
      const tags = parseTags(req.body.tags);

      const question = await update(id, { title, body, tags });
      flush();

      res.redirect("/questions/" + (question.parent ? question.parent : id));
    } catch (err) {
      next(err);
    }
  });

Questions.route("/:id").get(async (req, res, next) => {
  try {
    const id = req.params.id;
    const topic = await get(id);

    if (!topic) return next();

    if (topic.parent) return res.redirect(`/questions/${topic.parent}`);

    topic.body = render(topic.body).body;
    topic.reply_count = topic.replies.length;

    // A question saved without a title is named by its opening words, so
    // its page title, breadcrumb and search result aren't empty
    const title = topic.title || opening(topic.body);

    res.locals.breadcrumbs[res.locals.breadcrumbs.length - 1].label = title;
    topic.tags = topic.tags.map(tagLink);

    res.locals.title = title;
    res.locals.topics = topic.replies
      .filter((reply) => !!reply.body)
      .map((reply) => {
        reply.body = render(reply.body).body;
        reply.answered = moment(reply.created_at).fromNow();
        reply.answeredDateStamp = moment(reply.created_at).valueOf();
        return reply;
      });

    res.locals.topic = topic;
    // Edit only for someone signed in: for everyone else the link led to the
    // log-in page, which search engines found once per question. These
    // pages aren't cached by the proxy (proxy/config/blot-site.conf).
    res.locals.canEdit = !!(req.session && req.session.uid);
    res.locals.schema = qaPage(topic, title, res.locals.topics, req.params.id);
    res.render("questions/topic");
  } catch (err) {
    next(err);
  }
});

Questions.get(
  ["/tagged", "/tagged/:tag", "/tagged/:tag/page-:page"],
  async (req, res, next) => {
    try {
      // Pagination data

      if (!req.params.tag) return res.redirect(req.baseUrl + "/tags");

      if (req.params.page === "1")
        return res.redirect(
          req.baseUrl + "/tagged/" + encodeURIComponent(req.params.tag)
        );

      const page = req.params.page ? parseInt(req.params.page) : 1;
      const tag = req.params.tag;

      if (!Number.isInteger(page)) {
        return next();
      }

      if (!tag) {
        return next();
      }

      res.locals.prettyTag = lookup(tag);
      res.locals.breadcrumbs = res.locals.breadcrumbs.slice(0, 1).concat({
        label: lookup(tag),
        url: "/questions/tagged/" + encodeURIComponent(tag),
      });

      const { questions, stats } = await list({ tag, page });

      // A tag no question has, or a page past its last, is missing
      if (!questions.length) return next();

      const topics = questions;

      // We preview one line of the topic body on the question index page
      topics.forEach(function (topic) {
        const { body, summary } = render(topic.body);
        topic.body = body;
        topic.summary = summary;

        if (topic.tags) topic.tags = topic.tags.map(tagLink);

        topic.asked = moment(topic.created_at).fromNow();
        topic.askedDateStamp = moment(topic.created_at).valueOf();
      });

      res.locals.tag = tag;
      res.locals.title =
        `Questions about ${lookup(tag)}` + (page > 1 ? `, page ${page}` : "");
      res.locals.topics = topics;
      res.locals.paginator = Paginator(
        page,
        stats.page_size,
        stats.total,
        "/questions/tagged/" + encodeURIComponent(tag)
      );
      res.render("questions");
    } catch (err) {
      next(err);
    }
  }
);

// The text of some HTML, on one line
const text = (html) =>
  require("cheerio")
    .load(html || "", null, false)
    .text()
    .replace(/\s+/g, " ")
    .trim();

// The first words of a question's HTML, cut at a word under 60 characters
function opening(html) {
  const words = text(html);
  if (words.length <= 60) return words || "Untitled question";
  return words.slice(0, 60).replace(/\s+\S*$/, "") + "…";
}

// The question and its answers as schema.org's QAPage, for search results
function qaPage(topic, title, replies, id) {
  const url = config.protocol + config.host + "/questions/" + id;
  const date = (time) => {
    const parsed = new Date(parseInt(time, 10));
    return isNaN(parsed) ? undefined : parsed.toISOString();
  };
  const author = { "@type": "Person", name: "Anonymous" };

  const question = {
    "@type": "Question",
    name: title,
    text: text(topic.body) || title,
    answerCount: replies.length,
    dateCreated: date(topic.created_at),
    author,
  };

  if (replies.length)
    question.suggestedAnswer = replies.map((reply) => ({
      "@type": "Answer",
      text: text(reply.body),
      dateCreated: date(reply.created_at),
      // Each answer its own address, its anchor on the page
      url: url + "#answer-" + reply.id,
      author,
    }));

  return { "@type": "QAPage", mainEntity: question };
}

module.exports = Questions;
module.exports.tagLink = tagLink;
module.exports.parseTags = parseTags;
module.exports.cdata = cdata;
