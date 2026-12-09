"""Load the unpacked extension into the real Microsoft Edge (a throwaway profile that downloads into a
throwaway folder) and check the things only a real browser can show: the service worker starts, the side
panel opens without errors, and a picture a page hands to the browser really lands in FoX's folder under
FoX's name, while a download that is not ours keeps its own name."""
import base64, json, os, shutil, socket, struct, subprocess, sys, time, urllib.request

sys.stdout.reconfigure(encoding='utf-8', errors='replace')
HERE = os.path.dirname(os.path.abspath(__file__))
EDGE = os.environ.get('EDGE', r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe')
EXT = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, '..', 'extension'))
PORT = 9371
PROFILE = os.path.join(HERE, '.edge-profile')
SAVE_DIR = os.path.join(HERE, '.edge-downloads')
ITEM_ID = '1a2b3c4d-aaaa-4bbb-8ccc-000000000001'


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
    def __init__(self, url, on_event=None):
        self.s = ws_connect(url); self.n = 0; self.done = {}; self.on_event = on_event or (lambda c, m: None)

    def cmd(self, method, params=None):
        self.n += 1; my = self.n
        ws_send(self.s, json.dumps({'id': my, 'method': method, 'params': params or {}}))
        while my not in self.done:
            msg = ws_recv(self.s)
            if 'id' in msg: self.done[msg['id']] = msg
            else: self.on_event(self, msg)
        msg = self.done.pop(my)
        if 'error' in msg: raise RuntimeError(f'{method}: {msg["error"]}')
        return msg.get('result', {})

    def js(self, expr):
        r = self.cmd('Runtime.evaluate', {'expression': expr, 'returnByValue': True, 'awaitPromise': True})
        if 'exceptionDetails' in r: raise RuntimeError('JS: ' + json.dumps(r['exceptionDetails'])[:400])
        return r['result'].get('value')


def close_profile_edge(profile):
    """Stop every Edge process that uses THIS test profile. The user's own Edge is never touched."""
    ps = ("Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | Where-Object { $_.CommandLine -like '*"
          + profile.replace("'", "''") + "*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }")
    subprocess.run(['powershell', '-NoProfile', '-Command', ps], capture_output=True)
    time.sleep(1)


def remove_tree(folder):
    """Delete a folder a browser just used. Edge leaves read-only files and holds some for a moment after
    it is stopped; Python's rmtree gives up on those, so PowerShell is asked as well."""
    for _ in range(6):
        if not os.path.exists(folder): return
        shutil.rmtree(folder, ignore_errors=True)
        if not os.path.exists(folder): return
        subprocess.run(['powershell', '-NoProfile', '-Command',
                        "Remove-Item -Recurse -Force -LiteralPath '" + folder.replace("'", "''") + "' -ErrorAction SilentlyContinue"],
                       capture_output=True)
        if not os.path.exists(folder): return
        time.sleep(1)


def targets():
    return json.load(urllib.request.urlopen(f'http://127.0.0.1:{PORT}/json', timeout=2))


R = []


def T(name, ok, got=None):
    R.append(('PASS ' if ok else 'FAIL ') + name + ('' if ok else '  got=' + json.dumps(got, ensure_ascii=False)[:400]))


# A reused profile keeps the worker script cached for this extension VERSION: always start empty.
close_profile_edge(PROFILE)
for folder in (PROFILE, SAVE_DIR):
    remove_tree(folder)
if os.path.exists(PROFILE):
    print('RESULT FAIL: the old test profile could not be removed (is a test browser still open?): ' + PROFILE)
    sys.exit(1)
os.makedirs(os.path.join(PROFILE, 'Default'))
os.makedirs(SAVE_DIR, exist_ok=True)
with open(os.path.join(PROFILE, 'Default', 'Preferences'), 'w', encoding='utf-8') as fh:
    json.dump({'download': {'default_directory': SAVE_DIR, 'prompt_for_download': False},
               'profile': {'default_content_setting_values': {'automatic_downloads': 1}}}, fh)
subprocess.Popen([EDGE, '--headless=new', f'--remote-debugging-port={PORT}', f'--user-data-dir={PROFILE}', '--no-first-run',
                  f'--load-extension={EXT}', f'--disable-extensions-except={EXT}', '--window-size=1400,900', 'about:blank'],
                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    sw = None
    for _ in range(100):
        try:
            sw = next((t for t in targets() if t.get('type') == 'service_worker' and 'background/background.js' in t.get('url', '')), None)
            if sw: break
        except Exception: pass
        time.sleep(0.25)
    if not sw:
        print('RESULT FAIL: the service worker did not start (a syntax error, or importScripts failed?)')
        sys.exit(1)
    c = CDP(sw['webSocketDebuggerUrl'])
    c.cmd('Runtime.enable')
    d = json.loads(c.js("""(async () => { await ready; const m = chrome.runtime.getManifest(); return JSON.stringify({
      version: m.version, perms: m.permissions, build: BUILD, status: view.status,
      naming: typeof FOX_NAMING.buildNames, claim: typeof FOX_CLAIM.begin,
      fns: ['handleCheck','handleStart','handleStop','handleResolveFolder','pageCall','downloadItem','waitUntilAllowed'].filter(n => typeof self[n] !== 'function'),
      panel: typeof chrome.sidePanel, power: typeof (chrome.power && chrome.power.requestKeepAwake) }); })()"""))
    print(json.dumps(d))
    T('the service worker starts (version 2.2.0, downloader build)', d['version'] == '2.2.0' and 'downloader' in d['build'] and d['status'] == 'idle', d)
    T('importScripts loaded the naming and claim files in the real worker', d['naming'] == 'function' and d['claim'] == 'function' and d['fns'] == [], d)
    T('no debugger, no notifications, no content scripts: only what a downloader needs',
      sorted(d['perms']) == ['downloads', 'power', 'scripting', 'sidePanel', 'storage'] and d['power'] == 'function', d['perms'])

    # the real side panel page
    ext_id = sw['url'].split('/')[2]
    errors = []

    def on_panel(c2, m):
        if m.get('method') == 'Runtime.exceptionThrown':
            det = m['params']['exceptionDetails']
            errors.append((det.get('exception', {}).get('description') or det.get('text') or '')[:200])

    tab = json.load(urllib.request.urlopen(urllib.request.Request(
        f'http://127.0.0.1:{PORT}/json/new?chrome-extension://{ext_id}/sidepanel/sidepanel.html', method='PUT'), timeout=5))
    pc = CDP(tab['webSocketDebuggerUrl'], on_panel)
    pc.cmd('Runtime.enable')
    panel = None
    for _ in range(60):
        # the tab may still be loading: read the panel only once its elements are there
        if not pc.js("document.readyState === 'complete' && !!document.getElementById('quality-note')"):
            time.sleep(0.25)
            continue
        panel = json.loads(pc.js("""JSON.stringify({ ready: document.readyState, tab: document.getElementById('tab-line').textContent,
          start: document.getElementById('start').textContent, qualities: [...document.querySelectorAll('[data-quality]')].map(b => b.dataset.quality),
          note: document.getElementById('quality-note').textContent, picker: typeof window.showDirectoryPicker })"""))
        if panel['ready'] == 'complete' and panel['note']: break
        time.sleep(0.25)
    print(json.dumps(panel, ensure_ascii=False))
    T('the real side panel opens: four picture sizes (1K to 8K), a Download button, no Flow tab yet', panel['qualities'] == ['1K', '2K', '4K', '8K'] and panel['start'].startswith('Download') and 'Open a Flow project' in panel['tab'], panel)
    T('the folder window is available in the side panel', panel['picker'] == 'function', panel['picker'])
    T('the side panel has no script errors', errors == [], errors)

    # a real download, handed to the browser the way Flow does it (a blob: link with "download")
    page_url = f'http://127.0.0.1:{PORT}/json/version'
    c.js("(async () => { await chrome.tabs.create({ url: %s }); return 1; })()" % json.dumps(page_url))
    page = None
    for _ in range(40):
        page = next((t for t in targets() if t.get('type') == 'page' and t.get('url') == page_url), None)
        if page: break
        time.sleep(0.25)
    pg = CDP(page['webSocketDebuggerUrl'])
    for _ in range(40):
        if pg.js('location.href + "|" + document.readyState') == page_url + '|complete': break
        time.sleep(0.25)
    hand_over = """(() => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([new Uint8Array(2048)], { type: %s }));
      a.download = %s; document.body.appendChild(a); a.click(); return 1; })()"""
    c.js("""(() => { FOX_CLAIM.setPageHostForTests(/^127\\.0\\.0\\.1$/);
      FOX_CLAIM.begin([{ id: %s, name: '24.25 TP-25' }, { id: 'ffffffff-aaaa-4bbb-8ccc-000000000002', name: 'Second' }], 'FoX Flow Test/run 4K');
      FOX_CLAIM.arm({ id: %s, name: '24.25 TP-25' }); return 1; })()""" % (json.dumps(ITEM_ID), json.dumps(ITEM_ID)))
    pg.js(hand_over % (json.dumps('image/jpeg'), json.dumps('whatever Flow calls it.jpg')))
    got = None
    for _ in range(40):
        got = json.loads(c.js("(async () => { await FOX_CLAIM.poll(); return JSON.stringify(FOX_CLAIM.result(%s)); })()" % json.dumps(ITEM_ID)))
        if got: break
        time.sleep(0.25)
    want = os.path.join(SAVE_DIR, 'FoX Flow Test', 'run 4K', '24.25 TP-25.jpg')
    print(json.dumps(got), os.path.exists(want))
    T('real browser: the picture lands in FoX\'s folder under FoX\'s name', bool(got) and got.get('ok') and os.path.exists(want) and os.path.getsize(want) == 2048, [got, os.listdir(SAVE_DIR)])

    # not armed any more: a file whose name carries the id of another picture of the run is still matched; a text file is left alone
    c.js("(() => { FOX_CLAIM.disarm(); return 1; })()")
    pg.js(hand_over % (json.dumps('image/png'), json.dumps('caption_FFFFFFFF_4K.png')))
    pg.js(hand_over % (json.dumps('text/plain'), json.dumps('notes.txt')))
    by_id = os.path.join(SAVE_DIR, 'FoX Flow Test', 'run 4K', 'Second.png')
    plain = os.path.join(SAVE_DIR, 'notes.txt')
    for _ in range(40):
        if os.path.exists(by_id) and os.path.exists(plain): break
        time.sleep(0.25)
    T('real browser: a late file is matched by the media id in its name and keeps its type', os.path.exists(by_id), os.listdir(os.path.join(SAVE_DIR, 'FoX Flow Test', 'run 4K')))
    T('real browser: a file that is not a picture keeps its own name and place', os.path.exists(plain), os.listdir(SAVE_DIR))
    ended = json.loads(c.js("(() => { FOX_CLAIM.end(); return JSON.stringify(FOX_CLAIM.isActive()); })()"))
    pg.js(hand_over % (json.dumps('image/jpeg'), json.dumps('after the run.jpg')))
    after = os.path.join(SAVE_DIR, 'after the run.jpg')
    for _ in range(40):
        if os.path.exists(after): break
        time.sleep(0.25)
    T('real browser: after a run FoX touches no download at all', ended is False and os.path.exists(after), os.listdir(SAVE_DIR))

    # where is Downloads? (the tiny check file)
    root = c.js("(async () => { const r = await downloadsRoot(); return r; })()")
    time.sleep(0.5)
    T('real browser: FoX learns where Downloads is and deletes its check file',
      os.path.normcase(os.path.normpath(root or '')) == os.path.normcase(os.path.normpath(SAVE_DIR)) and not os.path.exists(os.path.join(SAVE_DIR, 'FoX Flow', 'fox-folder-check.txt')),
      [root, os.listdir(SAVE_DIR)])
    found = json.loads(c.js("(async () => JSON.stringify(await handleResolveFolder({ name: 'run 4K', files: ['24.25 TP-25.jpg', 'Second.png'] })))()"))
    T('real browser: a folder the user shows is found through the download history', found.get('rel') == 'FoX Flow Test/run 4K', found)
finally:
    close_profile_edge(PROFILE)
fails = [r for r in R if r.startswith('FAIL')]
print('RESULT %d/%d' % (len(R) - len(fails), len(R)))
print('\n'.join(R))
remove_tree(PROFILE)
remove_tree(SAVE_DIR)
sys.exit(1 if fails or not R else 0)
