"""Load an unpacked FoX extension folder (argv[1]) into the real Edge (throwaway profile) and check,
inside its real service worker, that the human-pace build starts: importScripts found the shared
table, the new permission is there, the account memory is written to real extension storage."""
import base64, json, os, socket, struct, subprocess, sys, time, urllib.request
sys.stdout.reconfigure(encoding='utf-8', errors='replace')
HERE = os.path.dirname(os.path.abspath(__file__))


def ws_connect(url):
    hostport, path = url[len('ws://'):].split('/', 1)
    host, port = hostport.split(':')
    s = socket.create_connection((host, int(port)), timeout=30)
    key = base64.b64encode(os.urandom(16)).decode()
    s.sendall((f'GET /{path} HTTP/1.1\r\nHost: {hostport}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
               f'Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n').encode())
    buf = b''
    while b'\r\n\r\n' not in buf:
        buf += s.recv(4096)
    return s


def ws_send(s, text):
    data = text.encode(); hdr = bytearray([0x81]); n = len(data)
    if n < 126: hdr.append(0x80 | n)
    elif n < 65536: hdr.append(0x80 | 126); hdr += struct.pack('>H', n)
    else: hdr.append(0x80 | 127); hdr += struct.pack('>Q', n)
    mask = os.urandom(4)
    s.sendall(bytes(hdr) + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))


def recv_exact(s, n):
    out = b''
    while len(out) < n:
        c = s.recv(n - len(out))
        if not c: raise RuntimeError('closed')
        out += c
    return out


def ws_recv(s):
    b1, b2 = recv_exact(s, 2); n = b2 & 0x7F
    if n == 126: n = struct.unpack('>H', recv_exact(s, 2))[0]
    elif n == 127: n = struct.unpack('>Q', recv_exact(s, 8))[0]
    return json.loads(recv_exact(s, n).decode('utf-8', 'replace'))


class CDP:
    """Re-entrant: events are handled while waiting, and handlers may issue commands."""
    def __init__(self, url, on_event):
        self.s = ws_connect(url); self.n = 0; self.done = {}; self.on_event = on_event; self.queue = []

    def cmd(self, method, params=None):
        self.n += 1; my = self.n
        ws_send(self.s, json.dumps({'id': my, 'method': method, 'params': params or {}}))
        while my not in self.done:
            msg = ws_recv(self.s)
            if 'id' in msg: self.done[msg['id']] = msg
            else: self.queue.append(msg)
            while self.queue and my not in self.done:
                self.on_event(self, self.queue.pop(0))
        msg = self.done.pop(my)
        if 'error' in msg: raise RuntimeError(f'{method}: {msg["error"]}')
        return msg.get('result', {})

    def js(self, expr):
        r = self.cmd('Runtime.evaluate', {'expression': expr, 'returnByValue': True, 'awaitPromise': True})
        if 'exceptionDetails' in r: raise RuntimeError('JS: ' + json.dumps(r['exceptionDetails'])[:300])
        return r['result'].get('value')


EDGE = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
EXT = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, '..', '..', 'extension'))
PORT3 = 9367
prof = os.path.join(HERE, '.edge-profile')
# A reused profile keeps the service-worker script it cached for this extension VERSION, so an
# edited background.js would not be the code under test. Always start from an empty profile.
import shutil
def close_profile_edge(profile):
    """Stop every Edge process that uses THIS test profile (Edge hands off to a new process after
    start, so killing the one we launched is not enough). The user's own Edge is never touched."""
    ps = ("Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | Where-Object { $_.CommandLine -like '*"
          + profile.replace("'", "''") + "*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }")
    subprocess.run(['powershell', '-NoProfile', '-Command', ps], capture_output=True)
    time.sleep(1)


close_profile_edge(prof)
shutil.rmtree(prof, ignore_errors=True)
proc = subprocess.Popen([EDGE, '--headless=new', f'--remote-debugging-port={PORT3}', f'--user-data-dir={prof}',
                         '--no-first-run', f'--load-extension={EXT}', f'--disable-extensions-except={EXT}',
                         '--window-size=1400,900', 'about:blank'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
R = []


def T(name, ok, got=None):
    R.append(('PASS ' if ok else 'FAIL ') + name + ('' if ok else '  got=' + json.dumps(got, ensure_ascii=False)[:300]))


try:
    sw = None
    for _ in range(100):
        try:
            tg = json.load(urllib.request.urlopen(f'http://127.0.0.1:{PORT3}/json', timeout=2))
            sw = next((t for t in tg if t.get('type') == 'service_worker' and 'background/background.js' in t.get('url', '')), None)
            if sw: break
        except Exception: pass
        time.sleep(0.25)
    ver = json.load(urllib.request.urlopen(f'http://127.0.0.1:{PORT3}/json/version', timeout=2))
    print('browser:', ver.get('Browser'), '| extension folder:', EXT)
    if not sw:
        print('RESULT FAIL: FoX service worker did not appear (the worker did not start — importScripts or a syntax error?)')
        print('targets:', [(t.get('type'), t.get('url', '')[:80]) for t in tg])
        sys.exit(1)
    c = CDP(sw['webSocketDebuggerUrl'], lambda c, m: None)
    c.cmd('Runtime.enable')
    d = json.loads(c.js("""(() => {
      const m = chrome.runtime.getManifest();
      return JSON.stringify({
        version: m.version, perms: m.permissions, build: typeof AF_BUILD === 'string' ? AF_BUILD : null,
        table: typeof FOX_PACE === 'object' && FOX_PACE ? Object.keys(FOX_PACE.profiles) : null,
        same: typeof PACE_PROFILES === 'object' && PACE_PROFILES === self.FOX_PACE.profiles,
        steady: typeof PACE_PROFILES === 'object' ? PACE_PROFILES.steady : null,
        ladder: typeof COOLDOWN_STEPS_MIN !== 'undefined' ? COOLDOWN_STEPS_MIN : null,
        power: typeof (chrome.power && chrome.power.requestKeepAwake),
        fns: ['sendGate','paceGate','visibleGate','leadGate','throttleGate','throttleSignal','readThrottleCards','paceDlGate','sendSpaced',
              'paceUpscaleResult','dlSaveResult','pauseStuck','keepAwake','syncKeepAwake',
              'flowNoticeTexts','cdpAttach','sendPromptTrusted','stagePromptTrusted','uploadRefsTrusted','downloadPipeline']
               .filter(n => typeof self[n] !== 'function'),
        status: state && state.status
      });
    })()"""))
    print(json.dumps(d, ensure_ascii=False))
    T('service worker started (version 1.9.0, build tag human-pace)', d['version'] == '1.9.0' and d['build'] and 'human-pace' in d['build'], [d['version'], d['build']])
    T('importScripts loaded the shared table in the REAL worker', d['table'] == ['steady', 'careful'] and d['same'] is True, d['table'])
    T('"power" permission granted and the API is there', 'power' in d['perms'] and d['power'] == 'function', [d['perms'], d['power']])
    T('all gate functions and the older trusted-input functions exist', d['fns'] == [], d['fns'])
    T('cooldown ladder present', isinstance(d['ladder'], list) and len(d['ladder']) == 3, d['ladder'])
    # the account memory goes to real extension storage and comes back
    out = json.loads(c.js("""(async () => {
      await paceReady;
      state.pace = 'steady';
      await paceNote(1, 'upscale');
      const s = await chrome.storage.local.get('foxPace');
      let awake = 'ok';
      try { keepAwake(true); keepAwake(false); } catch (e) { awake = String(e); }
      return JSON.stringify({ stored: s.foxPace ? s.foxPace.log.length : -1, keys: s.foxPace ? Object.keys(s.foxPace).sort() : [], awake,
                              gate: await paceDlGate(() => false, true) });
    })()"""))
    print(json.dumps(out, ensure_ascii=False))
    T('a recorded request is in real extension storage', out['stored'] == 1 and 'restUntil' in out['keys'] and 'flags' in out['keys'], out)
    T('keep-awake calls do not throw in the real worker', out['awake'] == 'ok', out['awake'])
    T('right after a request the download gate asks to wait (spacing), and stops when told', out['gate'] == 'stop', out['gate'])

    # the real side panel page, opened as a tab of the same extension
    ext_id = sw['url'].split('/')[2]
    errors = []

    def on_panel(c2, m):
        if m.get('method') == 'Runtime.exceptionThrown':
            d2 = m['params']['exceptionDetails']
            errors.append((d2.get('exception', {}).get('description') or d2.get('text') or '')[:200])

    new_tab = json.load(urllib.request.urlopen(urllib.request.Request(
        f'http://127.0.0.1:{PORT3}/json/new?chrome-extension://{ext_id}/sidepanel/sidepanel.html', method='PUT'), timeout=5))
    pc = CDP(new_tab['webSocketDebuggerUrl'], on_panel)
    pc.cmd('Runtime.enable')
    panel = None
    for _ in range(40):
        panel = json.loads(pc.js("""JSON.stringify({
          ready: document.readyState, table: !!(window.FOX_PACE && window.FOX_PACE.profiles && window.FOX_PACE.profiles.steady),
          active: (document.querySelector('#pace-group .seg-btn.active') || {dataset: {}}).dataset.pace || null,
          buttons: [...document.querySelectorAll('#pace-group .seg-btn')].map(b => b.dataset.pace),
          desc: (document.getElementById('pace-desc') || {}).textContent || '',
          note: (document.querySelector('.pace-note') || {}).textContent || '',
          rate: window.FOX_PACE ? Math.round(window.FOX_PACE.imagesPerHour(window.FOX_PACE.profiles.steady, 1, false, 1)) : null,
          dlWait: !!document.getElementById('dl-wait') })"""))
        if panel['ready'] == 'complete' and panel['desc']: break
        time.sleep(0.25)
    print(json.dumps(panel, ensure_ascii=False)[:500])
    T('real side panel: the shared pace table is loaded', panel['table'] is True, panel)
    T('real side panel: Steady / Careful / Fast, Steady selected', panel['buttons'] == ['steady', 'careful', 'off'] and panel['active'] == 'steady', panel)
    T('real side panel: the description shows the rate of the table', str(panel['rate']) in panel['desc'], panel['desc'])
    T('real side panel: the visibility note and the bulk-download status line are there', len(panel['note']) > 20 and panel['dlWait'] is True, panel)
    T('real side panel: no script errors', errors == [], errors)
finally:
    close_profile_edge(prof)
fails = [r for r in R if r.startswith('FAIL')]
print('RESULT %d/%d' % (len(R) - len(fails), len(R)))
print('\n'.join(R))
shutil.rmtree(prof, ignore_errors=True)
sys.exit(1 if fails or not R else 0)
