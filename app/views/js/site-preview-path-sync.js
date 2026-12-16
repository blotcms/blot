const iframe = document.querySelector("iframe");
const syncConfig = document.querySelector(
  "[data-preview-origin][data-preview-post-url]"
);

if (!iframe || !syncConfig) {
  return;
}

const previewOrigin = syncConfig.dataset.previewOrigin;
const postUrl = syncConfig.dataset.previewPostUrl;

if (!previewOrigin || !postUrl) {
  return;
}

const receiveMessage = function receiveMessage(e) {
  if (e.origin !== previewOrigin) return;

  const path = e.data.slice("iframe:".length);

  const http = new XMLHttpRequest();
  const params = "previewPath=" + path;
  http.open("POST", postUrl, true);
  http.setRequestHeader("Content-type", "application/x-www-form-urlencoded");
  http.send(params);
};

window.addEventListener("message", receiveMessage, false);
