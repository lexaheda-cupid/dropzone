#!/usr/bin/env bash
# Unpacks the GUI libraries headless Chromium needs, without root.
# The sandbox runs as an unprivileged user, so apt-get install is impossible;
# we download the .debs and extract them into /tmp/root, then point LD_LIBRARY_PATH at it.
# audit.js does that automatically. Re-run this only after the sandbox is reimaged.
set -u
DEST=/tmp/root
mkdir -p /tmp/debs && cd /tmp/debs || exit 1
PKGS="libnspr4 libnss3 libasound2t64 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libdrm2
libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libpango-1.0-0
libpangoft2-1.0-0 libcairo2 libatspi2.0-0t64 libx11-6 libxcb1 libavahi-common3 libavahi-client3
libdbus-1-3 libexpat1 libffi8 libglib2.0-0t64 libpcre2-8-0 libxau6 libxdmcp6 libbsd0 libmd0
libsystemd0 libcap2 libgcrypt20 libgpg-error0 liblz4-1 libzstd1 liblzma5 libmount1 libselinux1
libblkid1 libuuid1"
# shellcheck disable=SC2086
apt-get download $PKGS 2>&1 | tail -2
for f in *.deb; do dpkg-deb -x "$f" "$DEST" 2>/dev/null; done
echo "browser deps unpacked into $DEST"
