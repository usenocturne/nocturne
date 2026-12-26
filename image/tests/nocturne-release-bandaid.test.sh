#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
RELEASE=${SCRIPT_DIR}/../scripts/nocturne-release-bandaid
REPO_ROOT=$(CDPATH='' cd -- "${SCRIPT_DIR}/../.." && pwd)
TEST_ROOT=$(mktemp -d)
trap 'rm -rf "$TEST_ROOT"' EXIT

VERSION_CORE=4.2.0
BUILD_ID=20260804150000
VERSION=${VERSION_CORE}+${BUILD_ID}
MINIMUM_IMAGE_VERSION=4.1.0+20260803150000
EXPORT_ROOT=${TEST_ROOT}/export
IMAGES_ROOT=${TEST_ROOT}/images

IMAGE_DIR=$EXPORT_ROOT/$VERSION/image
mkdir -p "$TEST_ROOT/bin" "$IMAGE_DIR/assets"
printf 'preserve image sibling\n' > "$IMAGE_DIR/assets/image.swu"
IMAGE_SHA=$(sha256sum "$IMAGE_DIR/assets/image.swu" | awk '{print $1}')
IMAGE_SIZE=$(wc -c < "$IMAGE_DIR/assets/image.swu")
cat > "$TEST_ROOT/image.json" << EOF
{
  "update_id": "sibling-image",
  "version": "$VERSION",
  "channel": "stable",
  "kind": "image",
  "assets": [{"name": "image.swu", "size": $IMAGE_SIZE, "sha256": "$IMAGE_SHA"}]
}
EOF
cp "$TEST_ROOT/image.json" "$IMAGE_DIR/manifest.json"

cat > "$TEST_ROOT/bin/just" << 'SH'
#!/bin/sh
set -eu

case "${1:-}" in
  daemon-build | ui-build)
    exit 0
    ;;
esac

test "${1:-}" = -f
case "${3:-}" in
  package-bandaid)
    mkdir -p "$6"
    printf 'bandaid payload\n' > "$6/nocturne-bandaid.tar.zst"
    ;;
  package-bandaid-image)
    test "$5" = "$NOCTURNE_RELEASE_BANDAID_VERSION"
    mkdir -p "$(dirname "$6")"
    truncate -s 201326592 "$6"
    ;;
  publish-component)
    test "$4" = bandaid
    bun "$NOCTURNE_RELEASE_BANDAID_REPO_ROOT/nocturne-ota/scripts/publish-yocto-version.ts" \
      --source "$6" \
      --version "$5" \
      --channel "$8" \
      --kind "$4" \
      --minimum-image-version "$7" \
      --images-root "$NOCTURNE_OTA_IMAGES_DIR"
    ;;
  *)
    echo "unexpected just call: $*" >&2
    exit 1
    ;;
esac
SH
chmod +x "$TEST_ROOT/bin/just"

NOCTURNE_BUILD_ID=$BUILD_ID \
  NOCTURNE_PUBLISH_STAGE=$EXPORT_ROOT \
  NOCTURNE_OTA_IMAGES_DIR=$IMAGES_ROOT \
  NOCTURNE_RELEASE_BANDAID_REPO_ROOT=$REPO_ROOT \
  NOCTURNE_RELEASE_BANDAID_VERSION=$VERSION \
  PATH="$TEST_ROOT/bin:$PATH" \
  "$RELEASE" "$VERSION_CORE" "$MINIMUM_IMAGE_VERSION" stable > /dev/null

test -f "$EXPORT_ROOT/$VERSION/bandaid/manifest.json"
test -f "$EXPORT_ROOT/$VERSION/bandaid/assets/nocturne-bandaid.tar.zst"
test -f "$EXPORT_ROOT/$VERSION/bandaid/bandaid.ext4"
test "$(wc -c < "$EXPORT_ROOT/$VERSION/bandaid/bandaid.ext4" | tr -d ' ')" = 201326592
test ! -e "$EXPORT_ROOT/$VERSION/bandaid/assets/bandaid.ext4"
test ! -e "$IMAGES_ROOT"
cmp "$TEST_ROOT/image.json" "$IMAGE_DIR/manifest.json"
test "$(cat "$IMAGE_DIR/assets/image.swu")" = "preserve image sibling"

if NOCTURNE_BUILD_ID=$BUILD_ID \
  NOCTURNE_PUBLISH_STAGE=$EXPORT_ROOT \
  NOCTURNE_OTA_IMAGES_DIR=$IMAGES_ROOT \
  NOCTURNE_RELEASE_BANDAID_REPO_ROOT=$REPO_ROOT \
  NOCTURNE_RELEASE_BANDAID_VERSION=$VERSION \
  PATH="$TEST_ROOT/bin:$PATH" \
  "$RELEASE" "$VERSION_CORE" "$MINIMUM_IMAGE_VERSION" stable > "$TEST_ROOT/collision.log" 2>&1; then
  echo "bandaid release overwrote an existing export" >&2
  exit 1
fi
grep -q 'bandaid release already exists' "$TEST_ROOT/collision.log"

echo "Nocturne bandaid release tests passed"
