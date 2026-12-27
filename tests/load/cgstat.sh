#!/bin/sh
# Prints the counters of the cgroup ka-m6-load and of every container in it, one line per sample.
# usage: cgstat.sh <seconds between samples> | once. Each item is <container id or .>:<name>=<value>.
sample() {
  cd /sys/fs/cgroup/ka-m6-load 2>/dev/null || return 0
  set --
  for d in . [0-9a-f]*; do
    for f in memory.current memory.peak memory.max memory.swap.max cpu.max cpu.stat memory.stat memory.events memory.pressure io.stat; do
      [ -r "$d/$f" ] && set -- "$@" "$d/$f"
    done
  done
  [ $# -gt 0 ] && awk '
    FNR == 1 { n = split(FILENAME, p, "/"); f = p[n]; d = substr(p[n-1], 1, 12) }
    f == "memory.stat" { if ($1 ~ /^(anon|file|shmem|kernel)$/) printf "%s:%s=%s ", d, $1, $2; next }
    f == "memory.events" { if ($1 ~ /^(max|oom_kill)$/) printf "%s:events_%s=%s ", d, $1, $2; next }
    f == "cpu.stat" { if ($1 ~ /^(usage_usec|throttled_usec)$/) printf "%s:%s=%s ", d, $1, $2; next }
    f == "memory.pressure" { if ($1 == "full") { split($NF, k, "="); printf "%s:memory_stall_usec=%s ", d, k[2] } next }
    f == "io.stat" { for (i = 2; i <= NF; i++) { split($i, k, "="); if (k[1] == "rbytes") r[d] += k[2]; if (k[1] == "wbytes") w[d] += k[2] } next }
    { v = $1; for (i = 2; i <= NF; i++) v = v "," $i; printf "%s:%s=%s ", d, f, v }
    END { for (x in w) printf "%s:rbytes=%.0f %s:wbytes=%.0f ", x, r[x], x, w[x]; print "" }' "$@"
}
if [ "$1" = once ]; then sample; else while :; do sample; sleep "$1"; done; fi
