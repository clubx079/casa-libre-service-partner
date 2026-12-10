#!/bin/bash
# Nightly dump of the LeadGen database only (container leadgen-mongo). Keeps 14 days.
set -euo pipefail
DEST=/root/leadgen-backups
mkdir -p "$DEST"
URI=$(grep '^MONGO_URI=' /root/leadgen/server/.env | cut -d= -f2-)
STAMP=$(date +%Y%m%d-%H%M)
# mongodump runs inside the leadgen container; it only reads the leadgen database.
docker exec leadgen-mongo mongodump --uri="${URI/127.0.0.1:27019/127.0.0.1:27017}" --archive --gzip > "$DEST/leadgen-$STAMP.archive.gz"
find "$DEST" -name 'leadgen-*.archive.gz' -mtime +14 -delete
echo "$(date -Is) backup ok: $DEST/leadgen-$STAMP.archive.gz"
