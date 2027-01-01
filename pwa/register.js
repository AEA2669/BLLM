(() => {
  const installButton = document.getElementById('installAppBtn');
  const notificationButton = document.getElementById('enableNotificationsBtn');
  const updateButton = document.getElementById('updateAppBtn');
  const status = document.getElementById('pwaStatus');
  const offlineBanner = document.getElementById('offlineBanner');
  let installPrompt = null;
  let registration = null;

  if (location.protocol === 'https:' || location.protocol === 'http:') {
    const manifest = document.createElement('link');
    manifest.rel = 'manifest';
    manifest.href = './pwa/manifest.webmanifest';
    document.head.appendChild(manifest);
  }

  function setOfflineState(offline) {
    offlineBanner.hidden = !offline;
    if (offline) showNetworkNotification('You’re offline', 'The studio shell is available. Remote model libraries may need a connection.');
    else showNetworkNotification('Connection restored', 'You are back online. Your local studio data remains on this device.');
  }

  function notificationsEnabled() {
    try {
      return localStorage.getItem('lbai_notifications_enabled') === 'true';
    } catch {
      return false;
    }
  }

  async function showNetworkNotification(title, body) {
    if (!notificationsEnabled() || !('Notification' in window) || Notification.permission !== 'granted') return;
    try {
      const worker = registration || await navigator.serviceWorker.ready;
      await worker.showNotification(title, {
        body,
        icon: './assets/icon-192.png',
        badge: './assets/icon-192.png',
        tag: 'lbai-connectivity',
        renotify: false
      });
    } catch (error) {
      status.textContent = `Notification unavailable: ${error.message}`;
    }
  }

  function updateNotificationButton() {
    if (!('Notification' in window)) {
      notificationButton.disabled = true;
      notificationButton.textContent = 'Notifications unavailable';
      return;
    }
    const enabled = notificationsEnabled() && Notification.permission === 'granted';
    notificationButton.textContent = enabled ? 'Disable notifications' : 'Enable notifications';
    status.textContent = enabled ? 'Optional offline alerts are enabled.' : 'Notifications are off until you opt in.';
  }

  if (location.protocol === 'file:' || !('serviceWorker' in navigator)) {
    status.textContent = 'Install and offline caching require HTTPS or localhost.';
    notificationButton.disabled = !('Notification' in window);
  } else {
    navigator.serviceWorker.register('./sw.js', { scope: './' })
      .then(reg => {
        registration = reg;
        status.textContent = 'Offline app shell is ready on this device.';
        reg.addEventListener('updatefound', () => {
          const worker = reg.installing;
          if (!worker) return;
          worker.addEventListener('statechange', () => {
            if (worker.state === 'installed' && navigator.serviceWorker.controller) {
              updateButton.hidden = false;
              status.textContent = 'An app update is ready to install.';
            }
          });
        });
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          if (updateButton.dataset.reload === 'true') location.reload();
        });
      })
      .catch(error => {
        status.textContent = `Offline setup failed: ${error.message}`;
      });
  }

  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    installPrompt = event;
    installButton.hidden = false;
  });
  installButton.addEventListener('click', async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    await installPrompt.userChoice;
    installPrompt = null;
    installButton.hidden = true;
  });
  window.addEventListener('appinstalled', () => {
    installButton.hidden = true;
    status.textContent = 'Local Browser AI Studio is installed.';
  });

  notificationButton.addEventListener('click', async () => {
    if (!('Notification' in window)) return;
    if (Notification.permission === 'granted' && notificationsEnabled()) {
      try { localStorage.setItem('lbai_notifications_enabled', 'false'); }
      catch (error) { status.textContent = `Could not save notification preference: ${error.message}`; return; }
      updateNotificationButton();
      return;
    }
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      status.textContent = 'Notification permission was not granted; alerts remain off.';
      updateNotificationButton();
      return;
    }
    try { localStorage.setItem('lbai_notifications_enabled', 'true'); }
    catch (error) { status.textContent = `Could not save notification preference: ${error.message}`; return; }
    updateNotificationButton();
    await showNetworkNotification('Offline alerts enabled', 'You’ll be notified when this app loses or restores its connection.');
  });

  updateButton.addEventListener('click', async () => {
    if (!registration?.waiting) {
      await registration?.update();
      return;
    }
    updateButton.dataset.reload = 'true';
    registration.waiting.postMessage('SKIP_WAITING');
  });

  window.addEventListener('offline', () => setOfflineState(true));
  window.addEventListener('online', () => setOfflineState(false));
  setOfflineState(!navigator.onLine);
  updateNotificationButton();
})();
