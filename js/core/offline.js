const Offline = {
  show(scene) {
    if (!window.isSecureContext || !window.KRAMPUS_FILES || !('caches' in window)) return;
    let sw;
    try { sw = navigator.serviceWorker; } catch { return; } // blocked site data
    if (!sw) return;
    const scope = new URL('./', location.href).href, prefix = 'krampus:' + scope + ':';
    const size = (KRAMPUS_FILES.bytes / 1e6).toFixed(1) + ' MB';
    const panel = document.createElement('aside');
    panel.id = 'offline';
    panel.innerHTML = '<div role="status"></div><button></button><button>Remove download</button>';
    const [status, action, remove] = panel.children;
    panel.onkeydown = e => e.stopPropagation();
    document.getElementById('ui').prepend(panel);
    let reg, busy = false;
    function render(text, label, task, removable = false) {
      status.textContent = text;
      action.hidden = !label;
      action.textContent = label || '';
      action.onclick = () => {
        action.blur();
        run(task);
      };
      remove.hidden = !removable;
    }
    function progress(e) {
      if (busy && e.source?.scriptURL === scope + 'sw.js' && e.data?.krampusProgress != null) {
        render('Downloading · ' + e.data.krampusProgress + '%');
      }
    }
    // register() resolves before install finishes. Observe the worker directly,
    // including fast failures (e.g. the very first write exceeds the quota).
    async function watch(worker) {
      if (!worker) throw Error('Installation failed');
      render('Downloading · ' + size);
      if (worker.state === 'installing') worker.postMessage('progress');
      await new Promise((resolve, reject) => {
        function check() {
          if (worker.state === 'installing' || worker.state === 'activating') return;
          if (worker.state === 'installed' && !reg.active) return;
          worker.removeEventListener('statechange', check);
          if (worker.state === 'redundant') reject(Error('Installation failed'));
          else resolve();
        }
        worker.addEventListener('statechange', check);
        check();
      });
    }
    async function install() {
      reg = await sw.register('./sw.js', { updateViaCache: 'none' });
      await watch(reg.installing || reg.waiting || reg.active);
    }
    async function update() {
      await reg.update();
      if (reg.installing) await watch(reg.installing);
      else if (!reg.waiting) return 'Up to date';
    }
    async function repair() {
      const channel = new MessageChannel();
      const result = new Promise(resolve => { channel.port1.onmessage = e => resolve(e.data); });
      reg.active.postMessage('repair', [channel.port2]);
      if (!await result) throw Error('Repair failed');
    }
    async function refresh(note) {
      if (busy || !panel.isConnected) return;
      try {
        const current = await sw.getRegistration(scope);
        if (busy || !panel.isConnected) return;
        reg = current?.scope === scope ? current : null;
        const worker = reg?.installing || reg?.waiting || reg?.active;
        if (!worker) return render(note || 'Full game · ' + size, 'Make available offline', install);
        if (worker.scriptURL !== scope + 'sw.js') return render('Offline play unavailable');
        reg.onupdatefound = check;
        if (reg.installing || !reg.active) return run(() => watch(worker));
        if (reg.waiting) return render('Update ready · Close all game tabs to switch', null, null, true);
        const cache = await caches.open(prefix + KRAMPUS_FILES.version);
        const keys = new Set((await cache.keys()).map(r => r.url));
        if (busy) return;
        const complete = Object.keys(KRAMPUS_FILES.files).every(file => keys.has(new URL(file, scope).href));
        if (!complete) return render(note || 'Offline files missing', 'Repair download', repair, true);
        render(note ? note + ' · Ready offline' : 'Ready offline', 'Check for updates', update, true);
      } catch {
        render('Offline storage unavailable', 'Retry', check);
      }
    }
    async function run(task, failure = 'Download failed · Check connection and space') {
      if (busy) return;
      busy = true;
      render('Checking files…');
      let note;
      try { note = await task(); }
      catch { note = failure; }
      busy = false;
      await refresh(note);
    }
    remove.onclick = () => {
      remove.blur();
      if (!confirm('Remove the offline game? Your saves and settings will stay on this device.')) return;
      run(async () => {
        for (const key of await caches.keys()) if (key.startsWith(prefix)) await caches.delete(key);
        await reg?.unregister();
      }, 'Could not remove download');
    };
    const check = () => refresh();
    sw.addEventListener('message', progress);
    window.addEventListener('focus', check);
    window.addEventListener('online', check);
    scene.events.once('shutdown', () => {
      panel.remove();
      sw.removeEventListener('message', progress);
      window.removeEventListener('focus', check);
      window.removeEventListener('online', check);
      if (reg) reg.onupdatefound = null;
    });
    render('Checking offline files…');
    check();
  }
};
