const clfdate = require("helper/clfdate");

// The App was installed, uninstalled, suspended or unsuspended, or its
// permissions changed. Step 5 of #3354 reports the affected sites' health.
module.exports = async function installation(payload, { delivery }) {
  const installation = payload.installation || {};
  console.log(
    clfdate(),
    "GitHub: installation",
    payload.action,
    "installation",
    installation.id,
    "delivery",
    delivery
  );
};
