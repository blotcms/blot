// esbuild; CSS it can't parse is served as it was
const minifyCSS = require("../../../helper/minifyCSS");

const esbuild = require("esbuild");

// Only made smaller, never rewritten for older browsers. For that esbuild adds
// helpers, which in a plain script are global variables with short names, so
// two scripts on a page overwrote each other's (var r, var o). It also replaces
// import.meta, which older browsers lack, with an empty object.
const minifyJS = async (output) => {
  try {
    const result = await esbuild.transform(output, {
      minify: true,
      target: "esnext",
      loader: "js",
    });
    return result.code;
  } catch (error) {
    console.error("Error during minification:", error);
    return output;
  }
};

module.exports = {
  minifyCSS,
  minifyJS,
};
