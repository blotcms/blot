// esbuild; CSS it can't parse is served as it was
const minifyCSS = require("../../../helper/minifyCSS");

const esbuild = require("esbuild");

const minifyJS = async (output) => {
  try {
    const result = await esbuild.transform(output, {
      minify: true,
      target: "es6",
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
