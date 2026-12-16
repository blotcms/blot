function isHidden(path) {
  let hidden = false;

  const dirs = path.split("/");

  for (const i in dirs)
    if (dirs[i][0] === "_" || dirs[i][0] === ".") hidden = true;

  return hidden;
}

module.exports = isHidden;
