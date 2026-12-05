// Test helpers shared by the test pages. A page ends with finish(); run.sh reads the RESULT line.
const results = [];

function T(name, ok, got) {
  let shown = '';
  if (!ok) { try { shown = '  got=' + JSON.stringify(got); } catch (_) { shown = '  got=' + String(got); } }
  results.push((ok ? 'PASS ' : 'FAIL ') + name + shown.slice(0, 420));
}

function finish(extra) {
  const fails = results.filter(r => r.startsWith('FAIL')).length;
  document.getElementById('o').textContent =
    'RESULT ' + (results.length - fails) + '/' + results.length + ' ## ' + results.join(' ## ') + (extra ? ' ## ' + extra : '');
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const UUID = n => String(n).padStart(8, '0') + '-aaaa-4bbb-8ccc-' + String(n).padStart(12, '0');
