// The blog's plugin settings as they apply to the template being rendered.
//
// Image zoom belongs to the template: a template turns it on or off with a
// boolean local, image_zoom, which its settings page shows as a switch. The
// blog's old Zoomer setting applies only to templates that don't declare
// image_zoom, such as templates in a blog's folder written before it existed,
// so they keep working without anyone editing their files (#3351).
//
// Every post is marked for zoom when it is built (build/plugins/zoom), so this
// decides only whether a page loads Zoomer's script and styles.
module.exports = function templatePlugins(blog, template) {
  const plugins = (blog && blog.plugins) || {};
  const locals = (template && template.locals) || {};

  if (typeof locals.image_zoom !== "boolean") return plugins;

  const zoom = plugins.zoom || { options: {} };

  if (!!zoom.enabled === locals.image_zoom) return plugins;

  return { ...plugins, zoom: { ...zoom, enabled: locals.image_zoom } };
};
