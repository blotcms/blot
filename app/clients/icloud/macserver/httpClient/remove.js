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
    console.error(clfdate(), "Invalid blogID for remove client request", {
      blogID,
    });
    throw new Error("Invalid blogID");
  }

  if (!path || typeof path !== "string") {
    console.error(clfdate(), "Invalid path for remove client request", {
      path,
      blogID,
    });
    throw new Error("Invalid path");
  }

  if (args.length !== 2 && args.length !== 3) {
    console.error(
      clfdate(),
      "Invalid argument count for remove client request",
      {
        argsLength: args.length,
      }
    );
    throw new Error("Invalid number of arguments: expected 2 or 3");
  }

  console.log(
    clfdate(),
    `Issuing external delete for blogID: ${blogID}, path: ${path}`
  );
  const pathBase64 = Buffer.from(path).toString("base64");

  try {
    await pushInTurn(blogID, () =>
      fetch(`${remoteServer}/delete`, {
        method: "POST",
        headers: {
          Authorization,
          blogID,
          pathBase64,
          ...pendingHeader(turn),
        },
      })
    );
  } catch (error) {
    console.error(
      clfdate(),
      `Failed to issue external delete for blogID ${blogID}, path ${path}`,
      error
    );
    throw error;
  }

  console.log(clfdate(), `Delete successful`);
};
