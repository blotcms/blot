// The sandbox's fetch job, stubbed for an importer's specs: every asset is
// refused, so posts keep their remote links and no spec needs the network.
// pages maps a URL to the text to answer it with.
module.exports = function fakeFetch(pages = {}) {
  const sandboxFetch = require("../../../../../sandbox/fetch");
  const answer = (request) =>
    Object.prototype.hasOwnProperty.call(pages, request.url)
      ? {
          ok: true,
          status: 200,
          kind: "text",
          data: Buffer.from(pages[request.url]),
          headers: { contentType: "text/plain" },
        }
      : {
          ok: false,
          error: Object.assign(new Error("404"), { status: 404 }),
        };
  spyOn(sandboxFetch, "batch").and.callFake(async (requests) =>
    requests.map(answer)
  );
  spyOn(sandboxFetch, "many").and.callFake(async (requests) =>
    requests.map(answer)
  );
  return sandboxFetch;
};

// The error a promise rejects with (Jasmine 3.3 has no toBeRejectedWithError)
module.exports.rejection = async function rejection(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected the promise to reject");
};

// Where determine_path puts a post published at iso, and its Date line: the
// day is the local one, and CI runs in a time zone far from UTC
module.exports.dated = function dated(output, iso, slug) {
  const moment = require("moment");
  const day = moment(Date.parse(iso));
  return {
    file: require("path").join(
      output,
      day.format("YYYY"),
      day.format("MM-DD") + "-" + slug + ".txt"
    ),
    date: "Date: " + day.format("YYYY-MM-DD"),
  };
};
