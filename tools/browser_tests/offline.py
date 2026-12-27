"""Run with Playwright Chromium. Uses disposable copies, profiles and local servers."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import re
import shutil
import sys
import tempfile
from threading import Event, Thread

from playwright.sync_api import sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from offline_files import ROOT, generate


class GameServer(SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path.endswith('/assets/audio/music_lake.ogg'):
            self.server.release_track.wait(timeout=20)
        # Drop the connection halfway through fetching a new release.
        if self.server.interrupt and self.path.endswith('/assets/props/cabin.png'):
            self.server.disconnected = True
        if not self.server.disconnected:
            super().do_GET()

    def log_message(self, *args):
        pass


def exercise(browser, root, url, server):
    ctx = browser.new_context()
    errors = []
    ctx.on('weberror', lambda e: errors.append(str(e.error)))

    def title(suffix=''):
        page = ctx.new_page()
        page.goto(url + suffix)
        page.locator('#offline').wait_for()
        return page

    def see(page, text):
        try:
            page.locator('#offline').get_by_text(text).first.wait_for(timeout=15000)
        except Exception:
            print(page.locator('#offline').inner_text(), errors)
            raise

    p = title()
    see(p, 'Make available offline')
    assert not p.evaluate('navigator.serviceWorker.controller')
    p.evaluate("""async () => {
      await caches.open('unrelated');
      Game.newGame('sister');
      for (let i = 1; i <= 3; i++) { Game.S.coins = i; Game.save(i); }
      Settings.setVol('music', 0.4);
    }""")
    saves = p.evaluate('({...localStorage})')
    assert len(saves) == 4
    # Insufficient storage must not lock players out of online play.
    cdp = ctx.new_cdp_session(p)
    origin = p.evaluate('location.origin')
    cdp.send('Storage.overrideQuotaForOrigin', {'origin': origin, 'quotaSize': 1024 * 1024})
    p.get_by_text('Make available offline').click()
    see(p, 'Download failed')
    assert p.evaluate("__game.scene.isActive('Title')")
    assert p.evaluate('caches.keys()') == ['unrelated']
    cdp.send('Storage.overrideQuotaForOrigin', {'origin': origin})
    # Even HTTP 200 is a failure when the file doesn't match the release.
    track = root / 'assets/audio/music_lake.ogg'
    original = track.read_bytes()
    track.write_bytes(b'truncated')
    p.get_by_text('Make available offline').click()
    see(p, 'Download failed')
    assert p.evaluate("__game.scene.isActive('Title')")
    track.write_bytes(original)
    # Hold one track until another tab has joined the same installation.
    server.release_track.clear()
    p.get_by_text('Make available offline').click()
    see(p, 'Downloading ·')
    late = title('index.html')
    see(late, re.compile(r'Downloading · [1-9][0-9]?%'))
    server.release_track.set()
    see(late, 'Ready offline')
    late.close()
    see(p, 'Ready offline')
    assert p.evaluate("!document.activeElement.closest('#offline')")
    p.get_by_text('Check for updates').click()
    see(p, 'Up to date')
    p.keyboard.press('ArrowDown')
    p.wait_for_function("__game.scene.getScene('Title').sel !== 0")
    p.keyboard.press('w')
    p.wait_for_function("__game.scene.getScene('Title').sel === 0")
    p.keyboard.press('Escape')
    p.locator('#menu').wait_for()
    p.keyboard.press('Tab')
    assert not p.locator('#offline').is_visible()
    assert p.evaluate("!document.activeElement.closest('#offline')")
    p.keyboard.press('Escape')
    see(p, 'Ready offline')
    v1 = p.evaluate('KRAMPUS_FILES.version')
    cdp.send('Network.clearBrowserCache')
    p.close()
    ctx.set_offline(True)
    failed = []
    ctx.on('requestfailed', lambda req: failed.append(req.url))
    battle = title('?dev=1')
    see(battle, 'Ready offline')
    battle.evaluate('Sfx.init(); Menu.askLoad(2)')
    battle.wait_for_function("__game.scene.isActive('World') && Game.S.coins === 2")
    battle.evaluate("__game.scene.getScene('World').scene.restart({map:'lake', spawn:'west'})")
    battle.wait_for_function("Game.S.map === 'lake' && !!Sfx.mbuf.lake")
    battle.evaluate("""__game.scene.getScene('World').startBattle({
      id:'offline', enemies:['gingerbread'], bg:'forest'
    })""")
    battle.wait_for_function("__game.scene.isActive('Battle') && !!Sfx.mbuf.battle")
    assert battle.evaluate("__game.textures.exists('battle_bg_forest') && !!Sfx.buf.hit")
    assert battle.evaluate("fetch('assets/audio/music_lake.m4a').then(r => r.ok)")
    assert not failed, failed
    print(url, 'offline save, lake and battle OK', flush=True)

    ctx.set_offline(False)
    p = title('index.html')
    see(p, 'Ready offline')
    # The worker must leave unrelated URLs, even on the same host, alone.
    (root / 'other.txt').write_text('network')
    with p.expect_response(url + 'other.txt') as response:
        assert p.evaluate("fetch('other.txt').then(r => r.text())") == 'network'
    assert not response.value.from_service_worker
    # Simulate storage eviction and restore just the missing file.
    assert p.evaluate("""async () => (await caches.open('krampus:' + new URL('./', location.href).href +
        ':' + KRAMPUS_FILES.version)).delete('assets/audio/music_lake.ogg')""")
    p.reload()
    see(p, 'Repair download')
    p.get_by_text('Repair download').click()
    see(p, 'Ready offline')

    # Stage a new release, then cut the connection during the download.
    index = root / 'index.html'
    index.write_text(index.read_text().replace('</title>', ' release two</title>'))
    (root / 'offline-files.js').write_text(generate(root))
    server.interrupt = True
    p.get_by_text('Check for updates').click()
    see(p, 'Download failed')
    assert server.disconnected
    assert p.evaluate('KRAMPUS_FILES.version') == v1
    ctx.set_offline(True)
    p.close()
    p = title()
    see(p, 'Ready offline')
    assert p.evaluate('Game.load(2) && Game.S.coins === 2')
    assert p.evaluate('({...localStorage})') == saves
    server.interrupt = server.disconnected = False
    ctx.set_offline(False)
    p.get_by_text('Check for updates').click()
    see(p, 'Update ready')
    p.close()
    assert battle.evaluate("__game.scene.isActive('Battle')")
    assert battle.evaluate("(async () => !!(await navigator.serviceWorker.getRegistration()).waiting)()")
    assert 'release two' not in battle.evaluate("fetch('index.html').then(r => r.text())")
    ctx.set_offline(True)
    battle.close()
    p = title()
    see(p, 'Ready offline')
    assert p.evaluate('KRAMPUS_FILES.version') != v1
    assert 'release two' in p.title()
    assert len(p.evaluate('caches.keys()')) == 2
    p.once('dialog', lambda dialog: dialog.accept())
    p.get_by_text('Remove download').click()
    see(p, 'Make available offline')
    assert p.evaluate('caches.keys()') == ['unrelated']
    assert p.evaluate('({...localStorage})') == saves
    assert not errors, errors
    ctx.close()
    print(url, 'repair, failed update, deferred activation and removal OK', flush=True)


if __name__ == '__main__':
    with sync_playwright() as pw:
        browser = pw.chromium.launch(args=['--enable-unsafe-swiftshader'])
        for subdir in ('', 'krampus/'):
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp) / subdir
                for name in ['assets', 'css', 'js', 'vendor']:
                    shutil.copytree(ROOT / name, root / name)
                for name in ['manifest.webmanifest', 'index.html', 'sw.js', 'offline-files.js']:
                    shutil.copy(ROOT / name, root / name)
                handler = partial(GameServer, directory=tmp)
                with ThreadingHTTPServer(('127.0.0.1', 0), handler) as server:
                    server.release_track = Event()
                    server.release_track.set()
                    server.interrupt = server.disconnected = False
                    Thread(target=server.serve_forever, daemon=True).start()
                    try:
                        exercise(browser, root, f'http://127.0.0.1:{server.server_port}/{subdir}', server)
                    finally:
                        server.shutdown()
        browser.close()
