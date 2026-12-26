// =====================================================================
// sw.js — Service Worker for E2E Chat PWA
//
// Handles:
// 1. Offline caching of static assets (app shell)
// 2. Background sync for queued messages (sends when back online)
// 3. Push notification handling
// =====================================================================

// Bump this whenever static JS changes: assets are served cache-first, so an
// unchanged cache name keeps an OLD voice.js/chat.js alive and code fixes look
// like they "didn't apply".
//
// There are TWO halves to that rule, and forgetting either one is how a fix
// ends up visible in a test (which blocks this worker) and invisible in the
// app:
//
//   1. bump the file's `?v=` in index.html / login.html, because the page asks
//      for `chat.js?v=79` and a URL that never changes is a cache entry that
//      never expires; and
//   2. bump this name, which drops every entry of the previous generation.
//
// The fetch handler below no longer trusts a stale entry blindly — it serves
// the cached copy and refreshes it in the background — but a bump is still what
// makes the update land on THIS load rather than the next one.
//
// v20: `style.css?v=34` — the hover-revealed message receipt is out of flow, so
// hovering a message no longer pushes it up under the pointer (see the
// `.msg-status` rules in style.css).
// v23: `doc-preview.js?v=9` — the XLSX view renders in the same sandboxed
// frame the DOCX view uses; no SheetJS HTML reaches the app origin.
// v24: `crypto.js?v=12` — login only ever sends the raw password for an
// account the server flags as pre-hash legacy; typos and auth-params outages
// fail closed.
// v25: `crypto.js?v=13`, `auth.js?v=14`, `chat.js?v=83`, `admin.js?v=9` —
// hybrid (X25519 + ML-KEM-768) envelopes and hybrid (Ed25519 + ML-DSA-65)
// login signatures, IP-hash-only rate-limit buckets, and the newly tunable
// limits in the admin panel.
// v26: the inline scripts are gone — `script-src` has no 'unsafe-inline' (and
// no 'unsafe-eval'), so `icon-helper.js`, `sw-register.js`, `pair.js`,
// `box-setup.js` and the two sandboxed-preview bootstraps are real files that
// the offline shell must carry.
// v27: `style.css?v=36` (+ `chat.js?v=85`, `admin.js?v=10`,
// `soundboard-pairing.js?v=14`, `thread_categories_shortcuts.js?v=14`) —
// static inline `style="…"` attributes were extracted into `.u-*` classes at
// the end of style.css (tools/inline-style-to-class.mjs) so the custom-CSS
// upload can override them; `display`/`opacity` stayed inline because the app
// and tests read them back as visibility flags.
// v28: phase 2 of the same migration — static literal `el.style.x = '…'` writes
// became `.u-*` classes too (tools/js-style-writes-to-class.mjs; `chat.js?v=86`,
// `voice.js?v=38`, `admin.js?v=11`, `thread_categories_shortcuts.js?v=15`,
// `style.css?v=37`). Read-back properties (`display`, `opacity`, the drag/crop
// geometry, `backgroundImage`/`backgroundPosition`) and dynamic values stayed
// inline.
// v29: `chat.js?v=89` — the friend-code strip draws the QR glyph (not a camera)
// like the invite modal, and both reveal toggles swap the eye for a crossed-out
// eye while the code is on screen.
// v30: `crypto.js?v=17`, `auth.js?v=15` — a restore (any blob pull, pairing or
// password recovery) and a login both delete keys this build dropped
// (`e2e_invite_*`), and a restore only writes the bundle's current key set, so
// an old blob cannot put an invite code back on the device.
// v45: `voice.js?v=53` + `rtc-script-transform-shim.js?v=1` — E2EE works on
// older Chrome via the createEncodedStreams polyfill; E2EE worker accepts the
// shim's transformer messages.
// v54: `voice.js?v=60` — DM calls auto-select Server relay (opt-out in
// Settings → Voice), and mute/unmute reconnects the relay capture.
// v57: `voice.js?v=63` — the ringtone stops reliably when a DM call connects.
// v59: Linux desktop app moved to Chromium (CEF): all WebKitGTK workarounds
// are removed, relay audio capture/playback uses the AudioWorklet
// SharedArrayBuffer ring only, and `voice.js?v=65`, `style.css?v=39`,
// `relay-audio-processor.js?v=3`, `relay-capture-processor.js?v=1`.
// v60: `voice.js?v=66`, `relay-audio-processor.js?v=4` — relay audio playback
// keeps its buffer near 100 ms by resampling up to ±3 %, so the delay no
// longer grows over a long call when the sender's clock drifts.
// v61: `voice.js?v=67`, `relay-audio-processor.js?v=5` — the relay playback
// speed-up now grows with the buffer delay (up to 35 % faster), so a large
// delay is removed quickly instead of at a fixed 3 %.
// v62: `voice.js?v=68` — both ScriptProcessor playback fallbacks use the same
// delay-proportional speed-up with linear interpolation (no dropped bits);
// relay mic and screen audio for every member and both room types use it.
// v63: `hardware-acceleration.js?v=1`, `captions.js?v=6` — Settings → Display
// has one Hardware Acceleration setting; Live Captions follows it through
// WebGPU, and the Linux CEF shell always asks Chromium for the GPU.
// v64: `hardware-acceleration.js?v=2`, `captions.js?v=7` — separate switches
// for rendering hardware acceleration and GPU acceleration (Live Captions),
// off by default and refused when the browser cannot really provide them.
const CACHE_NAME = 'e2e-chat-v64';
const STATIC_ASSETS = [
    '/',
    '/index.html',
    '/login.html',
    '/style.css',
    '/chat.js',
    '/voice.js',
    '/rtc-script-transform-shim.js',
    '/e2ee-worker.js',
    '/relay-encode-worker.js',
    '/relay-tick-worker.js',
    '/crypto.js',
    '/secure-storage.js',
    '/doc-preview.js',
    // Sandboxed DOCX/XLSX preview bootstraps (external so the frame's
    // inherited CSP, which has no 'unsafe-inline', allows them).
    '/doc-preview-docx-boot.js',
    '/doc-preview-xlsx-boot.js',
    '/icon-helper.js',
    '/sw-register.js',
    '/pair.js',
    '/box-setup.js',
    '/thread_categories_shortcuts.js',
    '/roles.js',
    '/manifest.json',
    // The app's icons, generated from the single source of truth by
    // `npm run icon` (tools/box-icon.mjs). Cached so notifications and the
    // installed-app icon still resolve offline.
    '/favicon.ico',
    '/icons/icon-192.png',
    '/icons/icon-512.png',
    '/icons/icon-maskable-512.png',
    '/icons/apple-touch-icon.png',
    '/icons/badge-96.png',
];

// Install: cache static assets
self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then((cache) => cache.addAll(STATIC_ASSETS))
            .then(() => self.skipWaiting())
    );
});

// Activate: clean old caches
self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(
                keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))
            ))
            .then(() => self.clients.claim())
    );
});

// Fetch: network-first for API calls, cache-first for static assets
self.addEventListener('fetch', (event) => {
    const url = new URL(event.request.url);

    // API calls: network only (never cache encrypted data)
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws')) {
        event.respondWith(
            fetch(event.request).catch(() => {
                // Return a generic offline response for API calls
                return new Response(JSON.stringify({ error: 'Offline' }), {
                    status: 503,
                    headers: { 'Content-Type': 'application/json' },
                });
            })
        );
        return;
    }

    // HTML shells: network-first so deploys land immediately. Caching the
    // app shell cache-first meant a stale index.html (and its old ?v= script
    // URLs) could be served for weeks — code fixes appeared to "not apply".
    if (event.request.mode === 'navigate' || url.pathname === '/index.html' || url.pathname === '/login.html' || url.pathname === '/') {
        event.respondWith(
            fetch(event.request)
                .then((response) => {
                    if (response.ok) {
                        const clone = response.clone();
                        caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
                    }
                    return response;
                })
                .catch(() => caches.match(event.request).then((c) => c || caches.match('/index.html')))
        );
        return;
    }

    // Static assets: stale-while-revalidate.
    //
    // This was plain cache-first, which is the one strategy that can pin an old
    // file forever: the entry only exists because the app asked for it once, and
    // nothing ever expires it, so a changed chat.js or style.css could stay
    // invisible for as long as the cache lived while the same code was correct
    // in every test (the test runner blocks service workers). Serving the cached
    // copy immediately and refreshing it in the background keeps the load fast
    // and offline-capable, and guarantees the NEXT load has the current file
    // even if someone forgets the `?v=` bump.
    event.respondWith(
        caches.match(event.request)
            .then((cached) => {
                const refresh = fetch(event.request).then((response) => {
                    if (response.ok && response.type === 'basic') {
                        const clone = response.clone();
                        caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
                    }
                    return response;
                });
                if (cached) {
                    // Fire and forget: the cached copy is what this load uses.
                    refresh.catch(() => {});
                    return cached;
                }
                return refresh;
            })
            .catch(() => {
                // Offline fallback for navigation
                if (event.request.mode === 'navigate') {
                    return caches.match('/index.html');
                }
                return new Response('Offline', { status: 503 });
            })
    );
});

// Background Sync: send queued messages when back online
self.addEventListener('sync', (event) => {
    if (event.tag === 'send-queued-messages') {
        event.waitUntil(sendQueuedMessages());
    }
});

async function sendQueuedMessages() {
    // Open the IndexedDB to get queued messages
    const db = await openDB();
    const tx = db.transaction('message_queue', 'readwrite');
    const store = tx.objectStore('message_queue');
    const request = store.getAll();

    return new Promise((resolve, reject) => {
        request.onsuccess = async () => {
            const messages = request.result;
            for (const msg of messages) {
                try {
                    // Notify the client to send the message
                    const clients = await self.clients.matchAll();
                    clients.forEach((client) => {
                        client.postMessage({
                            type: 'flush-queued-message',
                            messageId: msg.id,
                            payload: msg.payload,
                        });
                    });
                    // Remove from queue
                    store.delete(msg.id);
                } catch (e) {
                    console.warn('Failed to send queued message:', e);
                }
            }
            resolve();
        };
        request.onerror = reject;
    });
}

function openDB() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open('e2e-chat-queue', 1);
        request.onupgradeneeded = (e) => {
            const db = e.target.result;
            if (!db.objectStoreNames.contains('message_queue')) {
                db.createObjectStore('message_queue', { keyPath: 'id' });
            }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

// Push Notifications
self.addEventListener('push', (event) => {
    if (!event.data) return;

    let data;
    try {
        data = event.data.json();
    } catch (_) {
        data = { title: 'E2E Chat', body: event.data.text() };
    }

    const options = {
        body: data.body || 'New message',
        icon: '/icons/icon-192.png',
        // Android paints the badge as a white silhouette, so it has to be the
        // monochrome mark rather than the full-colour icon (a colour bitmap
        // comes out as a solid blob).
        badge: '/icons/badge-96.png',
        tag: data.tag || 'e2e-chat',
        data: data.url || '/',
        actions: data.actions || [],
        vibrate: [100, 50, 100],
    };

    event.waitUntil(
        self.registration.showNotification(data.title || 'E2E Chat', options)
    );
});

// Notification click: open/focus the app
self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    const url = event.notification.data || '/';

    event.waitUntil(
        self.clients.matchAll({ type: 'window', includeUncontrolled: true })
            .then((clients) => {
                // Focus existing window if open
                for (const client of clients) {
                    if (client.url.includes(self.registration.scope) && 'focus' in client) {
                        client.postMessage({ type: 'navigate', url: url });
                        return client.focus();
                    }
                }
                // Open new window
                return self.clients.openWindow(url);
            })
    );
});
