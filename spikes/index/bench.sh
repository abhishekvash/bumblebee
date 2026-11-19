#!/usr/bin/env bash
# M0 step 4: ck index build / incremental refresh / disk on local repos.
# Usage: CK_MODEL=bge-small TIMEBOX=900 spikes/index/bench.sh <repo>...
# Builds into a source-only mirror (never inside the repo). A full build is time-boxed; when it is cut off,
# throughput (files/min) is extrapolated from the manifest.
set -uo pipefail
OUT=${BB_BENCH_DIR:-/tmp/bb-index-bench}
MODEL=${CK_MODEL:-bge-small}
TIMEBOX=${TIMEBOX:-900}
mkdir -p "$OUT"
indexed() { python3 -c "import json,sys;print(len(json.load(open(sys.argv[1]+'/.ck/manifest.json'))['files']))" "$1" 2>/dev/null || echo 0; }
printf "model\trepo\tfiles\tsrc_mb\tfull_s\tindexed\tfiles_per_min\tnoop_s\tincr10_s\tindex_mb\n"
for repo in "$@"; do
  name=$(basename "$repo")
  mirror="$OUT/$MODEL/$name"
  rm -rf "$mirror" && mkdir -p "$mirror"
  git -C "$repo" ls-files -z | grep -zE '\.(ts|tsx|js|jsx|mjs|cjs|py|go|vue|svelte|tf|rs|java|kt|rb)$' \
    | grep -zvE '(^|/)(node_modules|dist|build|vendor|\.next|coverage)/|\.min\.js$|\.d\.ts$' \
    | (cd "$repo" && xargs -0 tar -cf -) | tar -xf - -C "$mirror"
  files=$(find "$mirror" -type f | wc -l | tr -d ' ')
  src_mb=$(du -sm "$mirror" | cut -f1)
  t0=$(date +%s)
  (cd "$mirror" && timeout "$TIMEBOX" nice ck --index --model "$MODEL" -q . >/dev/null 2>&1)
  t1=$(date +%s)
  n=$(indexed "$mirror")
  fpm=$(python3 -c "print(round($n*60/max(1,$t1-$t0),1))")
  noop="-"; incr="-"
  if [ "$n" -ge "$files" ] || [ "$((t1-t0))" -lt "$TIMEBOX" ]; then
    a=$(date +%s); (cd "$mirror" && ck --index --model "$MODEL" -q . >/dev/null 2>&1); b=$(date +%s); noop=$((b-a))
    find "$mirror" -type f \( -name '*.ts' -o -name '*.py' -o -name '*.go' -o -name '*.js' \) -not -path '*/.ck/*' | head -10 \
      | while read -r f; do echo "// bb-bench $RANDOM" >> "$f"; done
    a=$(date +%s); (cd "$mirror" && ck --index --model "$MODEL" -q . >/dev/null 2>&1); b=$(date +%s); incr=$((b-a))
  fi
  idx_mb=$(du -sm "$mirror/.ck" 2>/dev/null | cut -f1 || echo 0)
  printf "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n" "$MODEL" "$name" "$files" "$src_mb" "$((t1-t0))" "$n" "$fpm" "$noop" "$incr" "$idx_mb"
done
