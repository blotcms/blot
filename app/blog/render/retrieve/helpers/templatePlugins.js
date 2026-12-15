// The blog's plugin settings as they apply to the template being rendered.
//
// Image zoom belongs to the template, not the blog: a template turns it on
// with a boolean local, image_zoom, which its settings page shows as a
// switch. A template without image_zoom: true has no zoom, whatever the
// blog's old Zoomer setting says. Bundled templates declare it false, since
// one copy serves every blog that uses it directly; a blog that turns the
// switch on gets its own copy (#3351).
//
// Every post is marked for zoom when it is built (build/plugins/zoom), so this
// decides only whether a page loads Zoomer's script and styles.

module.exports = function templatePlugins(blog, template) {
  const plugins = (blog && blog.plugins) || {};
  const locals = (template && template.locals) || {};
  const enabled = locals.image_zoom === true;
  const zoom = plugins.zoom || { options: {} };

  if (!!zoom.enabled === enabled) return plugins;

  return { ...plugins, zoom: { ...zoom, enabled } };
};
