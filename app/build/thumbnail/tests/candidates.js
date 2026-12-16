describe("candidates", function () {
  const candidates = require("../candidates");

  // metadata should be at top of queue
  // then the images in the html if there are any
  // in the order they appear in the post
  it("finds a thumbnail candidate", function () {
    const metadata = { thumbnail: "http://example.com/image-in-metadata.jpg" };
    const html = `<img src="/first-image.jpg">
      <div class="videoContainer" style="padding-bottom:56.25%"><iframe src="https://www.youtube.com/embed/YaT_5KoGh1Q?rel=0&wmode=transparent&rel=0&autohide=1&showinfo=0" frameborder="0" allowfullscreen></iframe></div>
      <img src="/second-image.jpg">`;

    expect(candidates(metadata, html)).toEqual([
      "http://example.com/image-in-metadata.jpg",
      "/first-image.jpg",
      "https://i.ytimg.com/vi/YaT_5KoGh1Q/maxresdefault.jpg",
      "http://img.youtube.com/vi/YaT_5KoGh1Q/mqdefault.jpg",
      "/second-image.jpg",
    ]);
  });

  it("uses mixed-case thumbnail metadata", function () {
    const metadata = { ThUmBnAiL: "http://example.com/mixed.jpg" };

    expect(candidates(metadata, "<p>Hello</p>")).toEqual([
      "http://example.com/mixed.jpg",
    ]);
  });

  it("skips a link card's image and icon", function () {
    const html = `<div class="link-card link-card--compact"><a class="link-card__anchor" href="https://example.com"><span class="link-card__thumbnail"><img src="/_link_cards/a-640.jpg"></span><span class="link-card__content"><span class="link-card__url"><img class="link-card__icon" src="/_link_cards/b-64.png"></span></span></a></div>
      <img src="/own-image.jpg">`;

    expect(candidates({}, html)).toEqual(["/own-image.jpg"]);
  });

  it("does not find a thumbnail candidate", function () {
    const metadata = {};
    const html = "<p>Hello, World!</p>";

    expect(candidates(metadata, html)).toEqual([]);
  });
});
