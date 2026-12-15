// The blog's plugin settings as they apply to the template being rendered.
//
// Image zoom belongs to the template: a blog's template turns it on or off
// with a boolean local, image_zoom, which its settings page shows as a switch.
// The blog's old Zoomer setting applies to templates that don't declare
// image_zoom, such as templates in a blog's folder written before it existed,
// so they keep working without anyone editing their files, and to bundled
// templates a blog uses directly, since one copy serves every blog. A blog's
// copy of a bundled template starts from that setting (models/template/
// clone.js), so nothing changes when a blog makes one (#3351).
//
// Every post is marked for zoom when it is built (build/plugins/zoom), so this
// decides only whether a page loads Zoomer's script and styles.
module.exports = function templatePlugins(blog, template) {
  const plugins = (blog && blog.plugins) || {};
  const locals = (template && template.locals) || {};

  if (typeof locals.image_zoom !== "boolean") return plugins;
  if (isBundled(template)) return plugins;

  const zoom = plugins.zoom || { options: {} };

  if (!!zoom.enabled === locals.image_zoom) return plugins;

  return { ...plugins, zoom: { ...zoom, enabled: locals.image_zoom } };
};

// A template's ID starts with its owner: SITE:blog, or <blogID>:<slug>
function isBundled(template) {
  return typeof template.id !== "string" || template.id.startsWith("SITE:");
}
