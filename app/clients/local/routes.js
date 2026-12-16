const Express = require("express");
const setup = require("./setup");
const disconnect = require("./disconnect");
const setClient = require("clients/util/setClient");

// It's important this is an Express router
// and not an Express app for reasons unknown
const Dashboard = Express.Router();

// By the time this middleware is mounted, blot
// has fetched the information about this user.
Dashboard.get("/", async function (req, res, next) {
  try {
    if (req.blog.client !== "local") {
      await setClient(req.blog, "local");
      req.blog.client = "local";
    }

    setup(req.blog.id).catch(function (err) {
      console.log("Error setting up", err);
    });

    res.render(__dirname + "/views/index.html");
  } catch (err) {
    next(err);
  }
});

Dashboard.route("/disconnect")
  .get(function (req, res) {
    res.render(__dirname + "/views/disconnect.html");
  })
  .post(async function (req, res, next) {
    try {
      await disconnect(req.blog.id);
    } catch (err) {
      return next(err);
    }

    next();
  });

module.exports = Dashboard;
