const Offline = {
  show(scene) {
    if (!window.isSecureContext || !window.KRAMPUS_FILES || !('caches' in window)) return;
    let sw;
    try { sw = navigator.serviceWorker; } catch { return; } // blocked site data
    if (!sw) return;
    const scope = new URL('./', location.href).href;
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
      action.onclick = () => { action.blur(); run(task); };
      remove.hidden = !removable;
    }
    function progress(e) {
      if (busy && e.source?.scriptURL === scope + 'sw.js' && e.data?.krampusProgress != null) {
        render('Downloading · ' + e.data.krampusProgress + '%');
      }
    }
    function request(task) {
      return new Promise((resolve, reject) => {
        const channel = new MessageChannel();
        const timer = setTimeout(() => finish('timeout'), 30000);
        function finish(result) {
          clearTimeout(timer);
          channel.port1.close();
          if (result === 'error' || result === 'timeout' || (result === 'busy' && task !== 'remove')) reject(Error(result));
          else resolve(result);
        }
        channel.port1.onmessage = e => finish(e.data);
        try { reg.active.postMessage(task, [channel.port2]); }
        catch { finish('error'); }
      });
    }
    // register() resolves before installation finishes, even on a fast quota failure.
    function watch(worker) {
      render('Downloading · ' + size);
      return new Promise((resolve, reject) => {
        function changed() {
          if (worker.state === 'installing' || worker.state === 'activating') return;
          if (worker.state === 'installed' && !reg.active) return;
          worker.removeEventListener('statechange', changed);
          if (worker.state === 'redundant') reject(Error('Installation failed'));
          else resolve();
        }
        worker.addEventListener('statechange', changed);
        if (worker.state === 'installing') worker.postMessage('progress');
        changed();
      });
    }

    // Keep one operation per panel so a slow status check cannot overwrite a newer result.
    async function run(task) {
      if (busy || !panel.isConnected) return;
      busy = true;
      render('Checking files…');
      try {
        const current = await sw.getRegistration(scope);
        reg = current?.scope === scope ? current : null;
        if (!reg && task === 'install') reg = await sw.register('./sw.js', { updateViaCache: 'none' });
        const worker = reg?.installing || reg?.waiting || reg?.active;
        if (!worker) return render('Full game · ' + size, 'Make available offline', 'install');
        if (worker.scriptURL !== scope + 'sw.js') return render('Offline play unavailable');
        reg.onupdatefound = check;
        if (task === 'remove') {
          if (await request('remove') === 'busy') {
            return render('Close other game tabs and try again', 'Check again', 'check', true);
          }
          return render('Full game · ' + size, 'Make available offline', 'install');
        }
        if (task === 'update' && !reg.installing && !reg.waiting) await reg.update();
        let complete = true;
        if (reg.active && !reg.installing && !reg.waiting) {
          complete = await request(task === 'repair' ? 'repair' : 'check');
        }
        // An automatic update can start while the active worker checks its cache.
        if (reg.installing || !reg.active) await watch(reg.installing || reg.waiting);
        if (reg.waiting) return render('Update ready · Close all game tabs to switch', null, null, true);
        if (!complete) return render('Missing or damaged files', 'Repair download', 'repair', true);
        render(task === 'update' ? 'Up to date · Ready offline' : 'Ready offline', 'Check for updates', 'update', true);
      } catch (error) {
        if (task === 'repair') {
          const reason = error.message === 'timeout' ? 'Repair timed out' : 'Repair failed';
          render(reason + ' · Check connection and retry', 'Repair download', 'repair', true);
        } else if (task === 'remove') {
          render('Could not remove download', 'Check again', 'check', true);
        } else if (task === 'install') {
          render('Download failed · Check connection and space', 'Make available offline', 'install');
        } else {
          render(task === 'update' ? 'Download failed · Current copy kept' : 'Offline check failed',
            'Retry', task, !!reg?.active);
        }
      } finally { busy = false; }
    }
    remove.onclick = () => {
      remove.blur();
      if (confirm('Remove the offline game? Your saves and settings will stay on this device.')) run('remove');
    };
    const check = () => run('check');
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
    check();
  }
};
