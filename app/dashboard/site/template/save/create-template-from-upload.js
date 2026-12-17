const Template = require("../../../../models/template");
const createTemplateWithUniqueName = require("./create-template-with-unique-name");

// Creates a template from the output of parse-uploaded-template.
//
// There is no atomic 'import these views' API: creating a template is one
// write and each view is another. We validate everything we can before
// starting, then write the views one at a time, and drop the whole template
// if any of them fails. Sequential rather than setMultipleViews, which fires
// every setView at once and reports only the last error it happened to see.
//
// Some failures cannot be caught in advance: setView checks partial
// dependency cycles against views already in the database, so two views in
// the same upload which reference each other only fail on the second write.
// That is what the rollback is for.

const dropTemplate = async (owner, templateID) => {
  try {
    await Template.drop.byID(owner, templateID);
  } catch (err) {
    console.error("Failed to roll back uploaded template", templateID, err);
  }
};

module.exports = async function createTemplateFromUpload({
  owner,
  name,
  locals = {},
  views = [],
}) {
  if (!owner) throw new Error("An owner is required to create a template");

  const template = await createTemplateWithUniqueName({
    owner,
    name,
    // No slug: Template.create derives one from the name it settles on, which
    // keeps the stored slug and the id routing resolves by in step even when
    // deduplication has had to trim the name
    locals,
    exhaustedMessage:
      "You already have too many templates with this name — rename it and try again",
  });

  try {
    for (const view of views) {
      await Template.setView(template.id, view);
    }
  } catch (err) {
    await dropTemplate(owner, template.id);
    throw err;
  }

  return template;
};
