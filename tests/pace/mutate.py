"""Mutation check: break one mechanism at a time in a COPY of the built engine and confirm that the
test pages notice. usage: python mutate.py [part of a mutant name ...]   (works in ./.mut; needs Chrome)"""
import io
import os
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.stdout.reconfigure(encoding='utf-8', errors='replace')

sys.path.insert(0, HERE)
from mutants import MUTANTS  # noqa: E402

PAGES = [('engine_test.html', '300000', '110'), ('sim_test.html', '1800000', '120'), ('aspect_test.html', '60000', '60'), ('collector_test.html', '60000', '60')]
REPO = os.path.abspath(os.path.join(HERE, '..', '..'))


def run(page, vt, deadline):
    chrome = os.environ.get('CHROME', 'C:/Program Files/Google/Chrome/Application/chrome.exe')
    out_path = os.path.join(MUT, 'out.txt')
    with open(out_path, 'wb') as fh:
        p = subprocess.Popen([chrome, '--headless=old', '--disable-gpu', '--no-first-run', '--allow-file-access-from-files',
                              '--window-size=1280,900', '--user-data-dir=' + os.path.join(MUT, '.chrome-profile'),
                              '--virtual-time-budget=' + vt, '--dump-dom',
                              'file:///' + os.path.join(MUT, 'tests', 'pace', page).replace(os.sep, '/')],
                             stdout=fh, stderr=subprocess.DEVNULL)
        try:
            p.wait(timeout=int(deadline))
        except subprocess.TimeoutExpired:
            subprocess.run(['taskkill', '/PID', str(p.pid), '/T', '/F'], capture_output=True)
            return 'TIMEOUT', ['(page hung)']
    text = io.open(out_path, encoding='utf-8', errors='replace').read()
    i = text.find('RESULT ')
    if i < 0:
        return 'NO RESULT', []
    lines = text[i:text.find('<', i)].split(' ## ')
    return lines[0], [ln[5:75] for ln in lines if ln.startswith('FAIL')]


MUT = os.path.join(HERE, '.mut')
if os.path.isdir(MUT):
    shutil.rmtree(MUT, ignore_errors=True)   # a crash-report folder can stay locked for a while
os.makedirs(os.path.join(MUT, 'tests', 'pace'), exist_ok=True)
for f in os.listdir(HERE):
    if f.endswith(('.html', '.js')):
        shutil.copy(os.path.join(HERE, f), os.path.join(MUT, 'tests', 'pace', f))
shutil.copytree(os.path.join(REPO, 'extension', 'shared'), os.path.join(MUT, 'extension', 'shared'), dirs_exist_ok=True)
os.makedirs(os.path.join(MUT, 'extension', 'background'), exist_ok=True)
good = io.open(os.path.join(REPO, 'extension', 'background', 'background.js'), encoding='utf-8').read().replace('\r\n', '\n')
TARGET = os.path.join(MUT, 'extension', 'background', 'background.js')

only = sys.argv[1:]
survivors = []
for name, old, new in MUTANTS:
    if only and not any(o in name for o in only):
        continue
    n = good.count(old)
    if n != (2 if name.startswith('sends counted only when confirmed') else 1):
        print('SKIP  %-62s (pattern found %d times)' % (name, n))
        survivors.append(name + ' [pattern]')
        continue
    io.open(TARGET, 'w', encoding='utf-8', newline='\n').write(good.replace(old, new))
    report = []
    caught = False
    for page, vt, dl in PAGES:
        head, fails = run(page, vt, dl)
        if fails or not head.startswith('RESULT'):
            caught = True
        report.append('%s %s%s' % (page.split('_')[0], head.replace('RESULT ', ''), (' ← ' + fails[0]) if fails else ''))
    print('%s %-62s %s' % ('KILLED' if caught else 'ALIVE!', name, ' | '.join(report)))
    if not caught:
        survivors.append(name)
print('\nmutants: %d, survivors: %d %s' % (len(MUTANTS) if not only else -1, len(survivors), survivors))
