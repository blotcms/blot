const CONTAINER_NAME = require("../config").container;

const CLF_MONTH = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function pad2(num) {
  const str = String(num);

  return (str.length === 1 ? "0" : "") + str;
}

module.exports = function clfdate() {
  const dateTime = new Date();

  const date = dateTime.getDate();
  const hour = dateTime.getHours();
  const mins = dateTime.getMinutes();
  const secs = dateTime.getSeconds();
  const year = dateTime.getFullYear();
  let offset = dateTime.getTimezoneOffset() / 60;

  if (offset > 0) {
    offset = "-" + pad2(offset) + "00";
  } else {
    offset = "+" + pad2(offset) + "00";
  }

  const month = CLF_MONTH[dateTime.getMonth()];

  return (
    "[" +
    pad2(date) +
    "/" +
    month +
    "/" +
    year +
    ":" +
    pad2(hour) +
    ":" +
    pad2(mins) +
    ":" +
    pad2(secs) +
    " " +
    offset +
    "]" +
    (CONTAINER_NAME ? " [" + CONTAINER_NAME + "]" : "")
  );
};
