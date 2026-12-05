#!/usr/bin/env bash
# Runs every test of FoX Flow Downloader. Needs Google Chrome; "--edge" also runs the real-browser
# test (needs Microsoft Edge and Python 3). Set CHROME / PY to override the paths. Exit 0 = all passed.
HERE="$(cd "$(dirname "$0")" && pwd -W 2>/dev/null || pwd)"
CHROME="${CHROME:-C:/Program Files/Google/Chrome/Application/chrome.exe}"
PY="${PY:-python}"
fail=0

page() {   # page.html  virtual-time-ms  deadline-s
  local out="$HERE/.page_out.txt"
  "$CHROME" --headless=old --disable-gpu --no-first-run --allow-file-access-from-files --window-size=1280,900 \
    --user-data-dir="$HERE/.chrome-profile" --virtual-time-budget="$2" --dump-dom "file:///$HERE/$1" > "$out" 2> /dev/null &
  local pid=$! winpid; winpid=$(cat /proc/$pid/winpid 2>/dev/null)
  for i in $(seq 1 "$3"); do kill -0 $pid 2>/dev/null || break; sleep 1; done
  if kill -0 $pid 2>/dev/null; then echo "TIMEOUT $1"; taskkill //PID "$winpid" //T //F > /dev/null 2>&1 || kill $pid; fi
  local res; res=$(grep -o 'RESULT [0-9]*/[0-9]*[^<]*' "$out" | head -1 | sed 's/ ## /\n/g')
  local head; head=$(echo "$res" | head -1)
  echo "$1: ${head:-NO RESULT}"
  echo "$res" | grep '^FAIL' && fail=1
  [ -z "$head" ] && fail=1
  local a b; a=$(echo "$head" | sed 's/RESULT \([0-9]*\)\/.*/\1/'); b=$(echo "$head" | sed 's/RESULT [0-9]*\/\([0-9]*\).*/\1/')
  [ "$a" != "$b" ] && fail=1
}

page naming_test.html 10000 60
page page_test.html 400000 120
page engine_test.html 40000000 180
page panel_test.html 60000 60
if [ "$1" = "--edge" ]; then
  "$PY" "$HERE/load_test.py" > "$HERE/.page_out.txt" 2>&1 || fail=1
  echo "load_test.py (real Edge): $(grep '^RESULT' "$HERE/.page_out.txt" || echo 'NO RESULT')"
  grep '^FAIL' "$HERE/.page_out.txt"
fi
[ $fail = 0 ] && echo "ALL PASSED" || echo "SOME FAILED"
exit $fail
