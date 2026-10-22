#!/usr/bin/env bash
# Runs every human-pace test against the extension in this repo. Needs Google Chrome and Python 3
# (set CHROME / PY to override the paths). Exit code 0 = everything passed.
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

page core_test.html 30000 60
page engine_test.html 300000 110
page sim_test.html 1800000 120
page rates_test.html 3000000 120
page collector_test.html 30000 60
page aspect_test.html 60000 60
if "$PY" "$HERE/build_panel_test.py" > /dev/null 2>&1; then page .panel-test/sidepanel/paneltest.html 30000 60
else echo "build_panel_test.py: FAILED to build the panel test page"; fail=1; fi
if [ "$1" = "--edge" ]; then
  "$PY" "$HERE/load_test.py" > "$HERE/.page_out.txt" 2>&1 || fail=1
  echo "load_test.py (real Edge): $(grep '^RESULT' "$HERE/.page_out.txt" || echo 'NO RESULT')"
  grep '^FAIL' "$HERE/.page_out.txt"
fi
[ $fail = 0 ] && echo "ALL PASSED" || echo "SOME FAILED"
exit $fail
