import { remoteServer, Authorization } from "../config.js";
import fetch from "./rateLimitedFetchWithRetriesAndTimeout.js";
import clfdate from "../util/clfdate.js";
import { pushInTurn } from "../limiters.js";
import { pendingHeader } from "../pathOrder.js";

export default async (...args) => {
  // options.turn: the action's turn (pathOrder.js), to tell Blot how many
  // changes are left
  const [blogID, path, { turn } = {}] = args;

  if (!blogID || typeof blogID !== "string") {
    console.error(clfdate(), "Invalid blogID for mkdir client request", {
      blogID,
    });
    throw new Error("Invalid blogID");
  }

  if (!path || typeof path !== "string") {
    console.error(clfdate(), "Invalid path for mkdir client request", {
      path,
      blogID,
    });
    throw new Error("Invalid path");
  }

  if (args.length !== 2 && args.length !== 3) {
    console.error(
      clfdate(),
      "Invalid argument count for mkdir client request",
      {
        argsLength: args.length,
      }
    );
    throw new Error("Invalid number of arguments: expected 2 or 3");
  }

  console.log(
    clfdate(),
    `Issuing external mkdir for blogID: ${blogID}, path: ${path}`
  );

  const pathBase64 = Buffer.from(path).toString("base64");

  let response;

  try {
    response = await pushInTurn(blogID, () =>
      fetch(`${remoteServer}/mkdir`, {
        method: "POST",
        headers: {
          Authorization, // Use the Authorization header
          blogID,
          pathBase64,
          ...pendingHeader(turn),
        },
      })
    );
  } catch (error) {
    console.error(
      clfdate(),
      `Failed to issue external mkdir for blogID ${blogID}, path ${path}`,
      error
    );
    throw error;
  }

  console.log(clfdate(), `Issuing external mkdir successful`);

  // true if Blot created the directory, false if it already existed
  return response.headers.get("directory-created") === "true";
};
