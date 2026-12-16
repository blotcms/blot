# The unit image, the OpenResty stage it is assembled from and the Node-only prod
# image under it, built together by .github/workflows/unit-image.yml (after proxy/build/build.sh has generated the
# proxy's config):
#
#   docker buildx bake -f config/docker/docker-bake.hcl unit
#
# Run it from the repository root: bake resolves the contexts below against the
# working directory, not this file's directory, and each dockerfile against its
# context. config/docker/Dockerfile's `FROM blot-proxy AS proxy` resolves to the
# proxy target below instead of an image. See "The unit image" in proxy/README.md for a local build.
#
# The versions come from config/versions.env, which bake reads from the
# environment (.github/actions/versions puts it there; locally,
# `set -a; . config/versions.env; set +a`). They have no defaults, so a build
# without them fails.
variable "NODE_BASE" {}
variable "PANDOC_VERSION" {}
variable "NSJAIL_VERSION" {}
variable "NSJAIL_COMMIT" {}
variable "OPENRESTY_VERSION" {}
variable "OPENRESTY_SHA256" {}
variable "NGINX_VERSION" {}
variable "RESTY_OPENSSL_VERSION" {}
variable "RESTY_OPENSSL_SHA256" {}
variable "RESTY_OPENSSL_PATCH_VERSION" {}
variable "RESTY_OPENSSL_PATCH_SHA256" {}
variable "RESTY_PCRE_VERSION" {}
variable "RESTY_PCRE_SHA256" {}
variable "DEHYDRATED_TAG" {}
variable "SOCKPROC_COMMIT" {}
variable "NGX_BROTLI_COMMIT" {}

target "proxy" {
  context    = "proxy"
  dockerfile = "Dockerfile"
  platforms  = ["linux/arm64"]
  args = {
    NODE_BASE                   = NODE_BASE
    OPENRESTY_VERSION           = OPENRESTY_VERSION
    OPENRESTY_SHA256            = OPENRESTY_SHA256
    NGINX_VERSION               = NGINX_VERSION
    RESTY_OPENSSL_VERSION       = RESTY_OPENSSL_VERSION
    RESTY_OPENSSL_SHA256        = RESTY_OPENSSL_SHA256
    RESTY_OPENSSL_PATCH_VERSION = RESTY_OPENSSL_PATCH_VERSION
    RESTY_OPENSSL_PATCH_SHA256  = RESTY_OPENSSL_PATCH_SHA256
    RESTY_PCRE_VERSION          = RESTY_PCRE_VERSION
    RESTY_PCRE_SHA256           = RESTY_PCRE_SHA256
    DEHYDRATED_TAG              = DEHYDRATED_TAG
    SOCKPROC_COMMIT             = SOCKPROC_COMMIT
    NGX_BROTLI_COMMIT           = NGX_BROTLI_COMMIT
  }
}

# The Node-only image the unit stage is built `FROM`. Built with the unit target
# in one bake run, its stages are built once. A pull request that does not
# change the unit image builds only this one, for app-e2e.
target "prod" {
  context    = "."
  dockerfile = "config/docker/Dockerfile"
  target     = "prod"
  platforms  = ["linux/arm64"]
  args = {
    NODE_BASE      = NODE_BASE
    PANDOC_VERSION = PANDOC_VERSION
    NSJAIL_VERSION = NSJAIL_VERSION
    NSJAIL_COMMIT  = NSJAIL_COMMIT
  }
}

target "unit" {
  inherits = ["prod"]
  target   = "unit"
  contexts = {
    blot-proxy = "target:proxy"
  }
}
