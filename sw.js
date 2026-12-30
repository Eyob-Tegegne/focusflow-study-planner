// FocusFlow service worker: caches the app shell so the planner
// opens and works offline after first load (guest and signed-in).
// Changes save on the device first and sync to the cloud when
// internet returns. It never caches Supabase API responses.
var CACHE = "focusflow-v2";
var SHELL = [
  "./", "./index.html", "./config.js",
  "./css/styles.css",
  "./js/curriculum.js", "./js/supabase.js", "./js/app.js",
  "./manifest.webmanifest", "./icon.svg"
];

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(CACHE).then(function (cache) { return cache.addAll(SHELL); })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        return key === CACHE ? null : caches.delete(key);
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener("fetch", function (event) {
  var url = new URL(event.request.url);
  // Only handle same-origin GET requests. Supabase calls always
  // go to the network so sync data is never stale.
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;
  event.respondWith(
    fetch(event.request).then(function (response) {
      var copy = response.clone();
      caches.open(CACHE).then(function (cache) { cache.put(event.request, copy); });
      return response;
    }).catch(function () {
      return caches.match(event.request).then(function (cached) {
        return cached || caches.match("./index.html");
      });
    })
  );
});
