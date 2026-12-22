#!/bin/sh
# Build-time preview: renders views with headless Blender and tiles them into one sheet.
# usage: tools/preview.sh model.vrm out_sheet.png "front,q3,back" [WxH] [pose] [poses.json key,key,...]  (with keys: one row per view, one column per pose)
set -e
MODEL="$1"; OUTP="$2"; VIEWS="${3:-front,q3,back,face}"; SIZE="${4:-500x750}"; POSE="${5:-t}"
TMP="${TMPDIR:-/tmp}/rizzi_prev_$$"; mkdir -p "$TMP"
/Applications/Blender.app/Contents/MacOS/Blender -b --factory-startup -P "$(dirname "$0")/blender_preview.py" -- "$MODEL" "$TMP/v" "$VIEWS" "$SIZE" "$POSE" ${6:+"$6"} ${7:+"$7"} >"$TMP/log.txt" 2>&1 || { tail -20 "$TMP/log.txt"; exit 1; }
python3 - "$TMP" "$VIEWS" "$OUTP" "${7:-}" <<'PY'
import sys
from PIL import Image
tmp, views, out, keys = sys.argv[1], sys.argv[2].split(','), sys.argv[3], [k for k in sys.argv[4].split(',') if k]
rows = [[Image.open(f'{tmp}/v_{k}_{v}.png') for k in keys] for v in views] if keys else [[Image.open(f'{tmp}/v_{v}.png') for v in views]]
w, h = rows[0][0].size
sheet = Image.new('RGB', (w * len(rows[0]), h * len(rows)))
for r, row in enumerate(rows):
    for c, im in enumerate(row):
        sheet.paste(im, (c * w, r * h))
sheet.save(out)
PY
rm -rf "$TMP"
