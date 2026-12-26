#!/bin/sh
set -eu

ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
mkdir "$WORK/scripts" "$WORK/bin" "$WORK/deploy"
cp "$ROOT/Justfile" "$WORK"
cp "$ROOT/scripts/nocturne-validate-build-id" "$WORK/scripts"
cd "$WORK"
export PATH="$WORK/bin:$PATH"

cat > scripts/nocturne-cmd.sh << 'EOF'
#!/bin/sh
printf '<%s>\n' "$@"
EOF
chmod +x scripts/nocturne-cmd.sh
test "$(just cmd --timeout 3 'dmesg | tail -30')" = '<--timeout>
<3>
<dmesg | tail -30>'

sed "s|/tmp/nocturne-console|$WORK/nocturne-console|g" "$ROOT/scripts/nocturne-cmd.sh" > scripts/nocturne-cmd.sh
touch nocturne-console.log
mkfifo nocturne-console.in
(
  IFS= read -r command < nocturne-console.in
  printf '%s\r\n' "$command"
  sleep 1
  sh -c "$command"
) >> nocturne-console.log &
console=$!
just cmd 'echo delayed' > reply
wait "$console"
test "$(cat reply)" = delayed

for program in docker kas-container lsusb; do
  printf '#!/bin/sh\nexit 0\n' > "bin/$program"
done
printf '#!/bin/sh\necho Darwin\n' > bin/uname
printf '#!/bin/sh\nexit 1\n' > bin/ssh
cat > bin/fastboot << 'EOF'
#!/bin/sh
echo "$*" >> calls
EOF
chmod +x bin/*
touch deploy/boot.vfat
SUPERBIRD_DEPLOY_DIR=deploy "$ROOT/scripts/nocturne-flash-fast" boot_a
test "$(cat calls)" = 'flash boot_a deploy/boot.vfat
reboot'

JUST=$(command -v just)
cat > bin/just << 'EOF'
#!/bin/sh
if [ "$1" = pull-deploy ]; then
  touch copy-attempted
  exit 1
fi
EOF
chmod +x bin/just
if NOCTURNE_SWUPDATE_SIGNING_MODE=development-unsigned "$JUST" build > build.log 2>&1; then
  echo "build ignored failed artifact copy" >&2
  exit 1
fi
test -e copy-attempted
