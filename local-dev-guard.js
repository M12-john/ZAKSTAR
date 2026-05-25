/**
 * Blocks broken file:// usage and missing Supabase.js before page boot scripts run.
 * Load immediately after Supabase.js on index.html, admin.html, payment.html.
 */
(function (global) {
  'use strict';

  const PORT = 8080;
  const base = 'http://localhost:' + PORT + '/';
  const isFile = location.protocol === 'file:';
  const missingDb = typeof global.LBA_DB === 'undefined';
  const notConfigured =
    !missingDb &&
    typeof global.LBA_DB.isConfigured === 'function' &&
    !global.LBA_DB.isConfigured();

  function adminMessage(html) {
    document.addEventListener('DOMContentLoaded', function () {
      var ov = document.getElementById('loadingOverlay');
      var login = document.getElementById('loginScreen');
      if (ov) ov.style.display = 'none';
      if (login) {
        login.style.display = 'flex';
        var err = document.getElementById('lgErr');
        if (err) {
          err.style.display = 'block';
          err.innerHTML = html;
        }
      }
    });
  }

  function paymentMessage(text) {
    document.addEventListener('DOMContentLoaded', function () {
      var ov = document.getElementById('loadingOverlay');
      if (ov) {
        ov.style.display = 'flex';
        ov.innerHTML =
          '<div class="lo-text" style="max-width:520px;text-align:center;line-height:1.5;padding:0 20px;">' +
          text +
          '</div>';
      }
    });
  }



  if (missingDb) {
    global.__LBA_BLOCK_BOOT__ = true;
    var miss =
      '<strong>Supabase.js did not load.</strong> Keep <code>Supabase.js</code> in the project root next to this page and refresh. ' +
      'Use <a href="' +
      base +
      'admin.html">http://localhost:' +
      PORT +
      '/admin.html</a> (not a copied subfolder).';
    if (/\/admin\.html$/i.test(location.pathname)) adminMessage(miss);
    else if (/\/payment\.html$/i.test(location.pathname)) paymentMessage(miss);
    return;
  }

  if (notConfigured && /\/admin\.html$/i.test(location.pathname)) {
    document.addEventListener('DOMContentLoaded', function () {
      var err = document.getElementById('lgErr');
      if (!err) return;
      err.style.display = 'block';
      err.innerHTML =
        'Supabase is not configured. Edit <code>Supabase.js</code> with your Project URL and anon key, then refresh.';
    });
  }
})(window);
