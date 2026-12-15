require("./template-editor-preview-iframe.js");

require("../controls/number-stepper.js");
// The color and font controls are shared with the brochure's template pages
// (js/template-customise.js), which preview a change instead of saving it
const color = require("../controls/color.js");
color.init(document, color.save);
require("../controls/range.js");
const font = require("../controls/font.js");
font.init(document, font.save);
require("../controls/highlighter.js");
require("../controls/boolean.js");
require("../controls/select.js");
require("../controls/tag-layouts.js");
require("../controls/text.js");
require("../controls/date.js");
require("../controls/upload.js");
require("../controls/folder-root.js");
require("../controls/favicon.js");
require("../controls/image-crop.js");
require("../controls/profile-photo-crop.js");
require("./menu-links.js");
require("./presets.js");
