const download_images = require("../download_images");

describe("download_images naming", function () {
  const nameFrom = download_images._nameFrom;
  const filenameFromContentDisposition =
    download_images._filenameFromContentDisposition;

  it("reads a quoted Content-Disposition filename", function () {
    expect(
      filenameFromContentDisposition(
        'inline;filename="Koa Etymology Pie Chart.jpg"'
      )
    ).toEqual("Koa Etymology Pie Chart.jpg");
  });

  it("reads an RFC 5987 Content-Disposition filename", function () {
    expect(
      filenameFromContentDisposition(
        "inline; filename*=UTF-8''Koa%20Etymology%20Pie%20Chart.jpg"
      )
    ).toEqual("Koa Etymology Pie Chart.jpg");
  });

  it("prefers Content-Disposition over an extension-less URL basename", function () {
    const url =
      "https://blogger.googleusercontent.com/img/a/AVvXsEgFVMWOiw9WlUf_pZvWu1U3iko0IikKVMN_yg79hHGSISG9NmEpmKXUHSF1cgb3HnaUGwLSamO0Lrfk93DWBjrjofgY-eO_fSUpL_xRnoByt0VBxPByLREtqG_4LFaItKLclPTyAloonludCg5_aIJ3nGBO9BWK2RHg5GQVN2hmUkwitGVjNFNdmzTRjCI";

    expect(
      nameFrom(url, {
        contentType: "image/jpeg",
        contentDisposition: 'inline;filename="Koa Etymology Pie Chart.jpg"',
      })
    ).toEqual("_Koa_Etymology_Pie_Chart.jpg");
  });

  it("collapses whitespace in filenames to underscores", function () {
    expect(
      nameFrom("https://example.com/photos/Vocab%20Tracker.jpg", {})
    ).toEqual("_Vocab_Tracker.jpg");

    expect(
      nameFrom("https://example.com/img/a/opaque", {
        contentType: "image/jpeg",
        contentDisposition: 'inline;filename="Koa  Posts\tper Month.jpg"',
      })
    ).toEqual("_Koa_Posts_per_Month.jpg");
  });

  it("uses Content-Type when the URL and disposition lack an extension", function () {
    const url = "https://example.com/img/a/opaque-id-without-extension";

    expect(
      nameFrom(url, {
        contentType: "image/png",
      })
    ).toEqual("_opaque-id-without-extension.png");
  });

  it("falls back to sharp format for extension-less URLs", function () {
    const url = "https://example.com/img/a/opaque-id-without-extension";

    expect(nameFrom(url, {}, "jpeg")).toEqual(
      "_opaque-id-without-extension.jpg"
    );
  });

  it("keeps an existing URL extension", function () {
    expect(
      nameFrom("https://example.com/photos/cat.png", {
        contentType: "image/jpeg",
      })
    ).toEqual("_cat.png");
  });
});
