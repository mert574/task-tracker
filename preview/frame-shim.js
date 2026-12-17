// Injected into extension pages by the preview server. Borrows the fake chrome API and clock from the host page.
(function () {
  var P = window.parent;
  if (P === window || !P.__fakeChrome) {
    location.replace('/#' + location.pathname);
    return;
  }
  window.chrome = P.__fakeChrome;
  var realNow = Date.now.bind(Date);
  Date.now = function () { return realNow() + P.__clock.offset; };
  if (!window.showDirectoryPicker) {
    window.showDirectoryPicker = function () { return Promise.reject(new Error('Folder backups only work in the installed extension, not in this preview.')); };
  }
})();
