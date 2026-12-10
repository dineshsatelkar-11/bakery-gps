/**
 * PayU phased rollout + transaction UI
 * Include after api.js on order.html and admin-payments.html:
 *   <script src="payu-rollout.js"></script>
 *
 * Settings keys (settings table):
 *   payu_open_to_all   = true | false
 *   payu_enabled_shops = JSON array of shop_id / login_username
 */
(function () {
  function settingVal(row) {
    if (!row) return '';
    if (Array.isArray(row)) return row[0] ? String(row[0].value || '') : '';
    return String(row.value || '');
  }

  var gate = { loaded: false, openAll: false, shops: [] };

  function loadGate() {
    if (gate.loaded) return Promise.resolve(gate);
    if (typeof api !== 'function') { gate.loaded = true; return Promise.resolve(gate); }
    return Promise.all([
      api({ action: 'getSetting', key: 'payu_open_to_all' }).catch(function () { return null; }),
      api({ action: 'getSetting', key: 'payu_enabled_shops' }).catch(function () { return null; })
    ]).then(function (res) {
      var open = String(settingVal(res[0]) || '').toLowerCase();
      gate.openAll = (open === 'true' || open === '1' || open === 'yes');
      var list = [];
      try { list = JSON.parse(settingVal(res[1]) || '[]'); } catch (e) { list = []; }
      if (!Array.isArray(list)) list = [];
      gate.shops = list.map(function (x) { return String(x).trim().toLowerCase(); }).filter(Boolean);
      gate.loaded = true;
      return gate;
    }).catch(function () {
      gate.loaded = true;
      return gate;
    });
  }

  function canUse() {
    if (typeof session === 'undefined' || !session) return false;
    try {
      if (typeof CONFIG !== 'undefined') {
        if (CONFIG.PAYU_OPEN === true || CONFIG.PAYU_OPEN === 1 || CONFIG.PAYU_OPEN === '1') return true;
        if (String(CONFIG.PAYU_MODE || '').toLowerCase() === 'live') return true;
      }
    } catch (e) {}
    if (gate.openAll) return true;
    var u = String(session.login_username || session.username || '').trim().toLowerCase();
    var sid = String(session.shop_id || '').trim().toLowerCase();
    var cid = String(session.customer_id || '').trim().toLowerCase();
    if (u === 'xyz111') return true;
    if (u && gate.shops.indexOf(u) >= 0) return true;
    if (sid && gate.shops.indexOf(sid) >= 0) return true;
    if (cid && gate.shops.indexOf(cid) >= 0) return true;
    return false;
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&').replace(/</g, '<').replace(/>/g, '>');
  }

  function renderCustomerTxns() {
    var box = document.getElementById('payuTxnBox');
    if (!box || typeof session === 'undefined' || !session || typeof CONFIG === 'undefined') return;
    var shopId = String(session.shop_id || '').trim();
    var user = String(session.login_username || session.username || '').trim();
    if (!shopId && !user) { box.style.display = 'none'; return; }
    var url = CONFIG.SUPABASE_URL + '/rest/v1/payment_attempts?select=txnid,status,amount,payu_status,mihpayid,payment_mode,error_message,started_at,completed_at&order=started_at.desc&limit=8';
    if (shopId) url += '&shop_id=eq.' + encodeURIComponent(shopId);
    else url += '&login_username=eq.' + encodeURIComponent(user.toLowerCase());
    fetch(url, {
      headers: {
        apikey: CONFIG.SUPABASE_ANON_KEY,
        Authorization: 'Bearer ' + CONFIG.SUPABASE_ANON_KEY
      }
    }).then(function (r) { return r.ok ? r.json() : []; }).then(function (rows) {
      rows = Array.isArray(rows) ? rows : [];
      if (!rows.length) { box.style.display = 'none'; box.innerHTML = ''; return; }
      box.style.display = 'block';
      box.innerHTML = '<div style="font-size:12px;font-weight:800;color:#1e293b;margin-bottom:8px">Recent payments</div>' +
        rows.map(function (r) {
          var st = String(r.status || 'started').toLowerCase();
          var ok = st === 'success';
          var fail = st === 'failed' || st === 'abandoned';
          var color = ok ? '#1a5a38' : (fail ? '#c8382a' : '#7a4800');
          var bg = ok ? '#e8f5e9' : (fail ? '#fde8e8' : '#fff8e1');
          var label = ok ? 'Success' : (fail ? 'Failed' : 'Pending');
          var when = r.completed_at || r.started_at || '';
          var whenS = when ? new Date(when).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
          var amt = r.amount != null ? Number(r.amount) : 0;
          var ref = r.mihpayid || r.txnid || '';
          var mode = r.payment_mode || 'PayU';
          var err = fail && r.error_message ? ('<div style="font-size:10px;color:#c8382a;margin-top:3px">' + esc(String(r.error_message).slice(0, 120)) + '</div>') : '';
          return '<div style="border:1px solid #e2e8f0;border-radius:10px;padding:10px;margin-bottom:6px;background:#fff">' +
            '<div style="display:flex;justify-content:space-between;gap:8px;align-items:center">' +
              '<div style="font-size:14px;font-weight:800;color:#1e293b">\u20b9' + amt.toLocaleString('en-IN', { maximumFractionDigits: 2 }) + '</div>' +
              '<span style="background:' + bg + ';color:' + color + ';border-radius:6px;padding:2px 8px;font-size:10px;font-weight:800">' + label + '</span>' +
            '</div>' +
            '<div style="font-size:11px;color:#64748b;margin-top:4px">' + esc(mode) + (whenS ? ' \u00b7 ' + whenS : '') + '</div>' +
            (ref ? '<div style="font-size:10px;color:#94a3b8;font-family:monospace;margin-top:2px">Txn ' + esc(String(ref).slice(0, 28)) + '</div>' : '') +
            err + '</div>';
        }).join('');
    }).catch(function () { box.style.display = 'none'; });
  }

  function ensureCustomerTxnBox() {
    if (document.getElementById('payuTxnBox')) return;
    var anchor = document.getElementById('payuBox') || document.getElementById('payRequestBtn');
    if (!anchor || !anchor.parentNode) return;
    var box = document.createElement('div');
    box.id = 'payuTxnBox';
    box.style.cssText = 'display:none;background:#fff;border:1.5px solid #e2e8f0;border-radius:14px;padding:12px;margin:10px 0';
    anchor.parentNode.insertBefore(box, anchor.nextSibling);
  }

  function hookCustomer() {
    if (typeof _canUsePayU !== 'function') return;
    var orig = window._canUsePayU;
    window._canUsePayU = function () {
      try { if (orig && orig()) return true; } catch (e) {}
      return canUse();
    };
    ensureCustomerTxnBox();
    loadGate().then(function () {
      try { if (typeof renderPayUBox === 'function') renderPayUBox(); } catch (e) {}
      try { if (typeof renderPaymentsTab === 'function') renderPaymentsTab(); } catch (e2) {}
      renderCustomerTxns();
    });
    setInterval(function () {
      if (document.getElementById('payuTxnBox') && document.getElementById('payuTxnBox').offsetParent !== null) {
        renderCustomerTxns();
      }
    }, 30000);
  }

  function injectAdmin() {
    var tabs = document.getElementById('paySubtabs');
    if (!tabs || document.getElementById('pay-txns-btn')) return;

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'pay-txns-btn';
    btn.setAttribute('data-tab', 'pay-txns');
    btn.textContent = '\ud83d\udcb3 Transactions';
    btn.onclick = function () { showTxnTab(); };
    tabs.appendChild(btn);

    var page = document.createElement('div');
    page.className = 'page';
    page.id = 'pg-pay-txns';
    page.innerHTML =
      '<div style="font-size:13px;font-weight:900;color:#4a2f14;margin-bottom:6px">\ud83d\udcb3 PayU transactions</div>' +
      '<div style="font-size:11px;color:#8a7a6a;margin-bottom:10px;line-height:1.45">Every PayU try: started, success, failed. Shows shop, amount, txn id, status.</div>' +
      '<div class="card" style="padding:12px;margin-bottom:10px">' +
        '<div style="font-size:12px;font-weight:900;color:#4a2f14;margin-bottom:6px">Enable PayU</div>' +
        '<label style="display:flex;align-items:center;gap:8px;font-size:12px;font-weight:700;margin-bottom:8px">' +
          '<input type="checkbox" id="payu-open-all" style="width:18px;height:18px"> Enable for all customers' +
        '</label>' +
        '<div style="font-size:11px;color:#8a7a6a;margin-bottom:6px">Or enable selected shops (one per line: shop_id or login username)</div>' +
        '<textarea id="payu-enabled-list" rows="4" style="width:100%;padding:8px;border:1.5px solid #e8dfd2;border-radius:10px;font-size:12px;font-family:monospace;box-sizing:border-box" placeholder="xyz111\n3249544000000119101"></textarea>' +
        '<div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap">' +
          '<button type="button" class="btn-sm" style="background:#4a2f14;color:#fff;padding:8px 12px;border:none;border-radius:8px;font-weight:800" onclick="window._payuSaveEnable()">Save enable list</button>' +
          '<button type="button" class="btn-sm btn-grey" style="padding:8px 12px" onclick="window._payuLoadTxns()">\u21bb Refresh txns</button>' +
        '</div>' +
        '<div id="payu-enable-msg" style="font-size:11px;margin-top:6px;font-family:monospace;color:#8a7a6a"></div>' +
      '</div>' +
      '<div id="payu-txn-list"><div style="text-align:center;padding:16px;color:#8a7a6a;font-size:12px">Open tab to load\u2026</div></div>';
    var host = document.querySelector('.page') ? document.querySelector('.page').parentNode : document.body;
    host.appendChild(page);

    window._payuSaveEnable = function () {
      var open = !!(document.getElementById('payu-open-all') || {}).checked;
      var raw = String((document.getElementById('payu-enabled-list') || {}).value || '');
      var list = raw.split(/[\n,]+/).map(function (s) { return s.trim(); }).filter(Boolean);
      var msg = document.getElementById('payu-enable-msg');
      Promise.all([
        apiPost({ action: 'setSetting', key: 'payu_open_to_all', value: open ? 'true' : 'false' }),
        apiPost({ action: 'setSetting', key: 'payu_enabled_shops', value: JSON.stringify(list) })
      ]).then(function () {
        if (msg) msg.textContent = 'Saved. Open to all: ' + (open ? 'ON' : 'off') + '. Selected: ' + list.length;
        gate.loaded = false;
        loadGate();
      }).catch(function (e) {
        if (msg) msg.textContent = 'Save failed: ' + (e && e.message ? e.message : e);
      });
    };

    window._payuLoadEnable = function () {
      loadGate().then(function () {
        var cb = document.getElementById('payu-open-all');
        var ta = document.getElementById('payu-enabled-list');
        if (cb) cb.checked = !!gate.openAll;
        if (ta) ta.value = (gate.shops || []).join('\n');
      });
    };

    window._payuLoadTxns = function () {
      var listEl = document.getElementById('payu-txn-list');
      if (!listEl || typeof CONFIG === 'undefined') return;
      listEl.innerHTML = '<div style="text-align:center;padding:16px;color:#8a7a6a;font-size:12px">Loading\u2026</div>';
      var url = CONFIG.SUPABASE_URL + '/rest/v1/payment_attempts?select=*&order=started_at.desc&limit=50';
      fetch(url, {
        headers: {
          apikey: CONFIG.SUPABASE_ANON_KEY,
          Authorization: 'Bearer ' + CONFIG.SUPABASE_ANON_KEY
        }
      }).then(function (r) { return r.ok ? r.json() : []; }).then(function (rows) {
        rows = Array.isArray(rows) ? rows : [];
        if (!rows.length) {
          listEl.innerHTML = '<div style="text-align:center;padding:16px;color:#8a7a6a;font-size:12px">No transactions yet.</div>';
          return;
        }
        listEl.innerHTML = rows.map(function (r) {
          var st = String(r.status || 'started').toLowerCase();
          var ok = st === 'success';
          var fail = st === 'failed' || st === 'abandoned';
          var color = ok ? '#1a5a38' : (fail ? '#c8382a' : '#7a4800');
          var when = r.completed_at || r.started_at || '';
          var whenS = when ? new Date(when).toLocaleString('en-IN') : '';
          var amt = r.amount != null ? Number(r.amount) : 0;
          return '<div class="card" style="padding:10px 12px;margin-bottom:8px">' +
            '<div style="display:flex;justify-content:space-between;gap:8px;align-items:center">' +
              '<div><b>' + esc(r.shop_name || r.shop_id || '\u2014') + '</b>' +
                '<div style="font-size:11px;color:#8a7a6a;font-family:monospace">' + esc(r.login_username || '') + '</div></div>' +
              '<div style="text-align:right"><div style="font-weight:900">\u20b9' + amt.toLocaleString('en-IN', { maximumFractionDigits: 2 }) + '</div>' +
                '<div style="font-size:11px;font-weight:800;color:' + color + '">' + esc(st) + '</div></div>' +
            '</div>' +
            '<div style="font-size:11px;color:#64748b;margin-top:6px">' + esc(whenS) + (r.payment_mode ? ' \u00b7 ' + esc(r.payment_mode) : '') + '</div>' +
            '<div style="font-size:10px;color:#94a3b8;font-family:monospace;margin-top:2px">txn ' + esc(r.txnid || '') +
              (r.mihpayid ? ' \u00b7 id ' + esc(r.mihpayid) : '') + '</div>' +
            (r.error_message ? '<div style="font-size:11px;color:#c8382a;margin-top:4px">' + esc(String(r.error_message).slice(0, 160)) + '</div>' : '') +
          '</div>';
        }).join('');
      }).catch(function (e) {
        listEl.innerHTML = '<div style="color:#c8382a;font-size:12px;padding:12px">Failed to load: ' + esc(e && e.message ? e.message : e) + '</div>';
      });
    };

    window._payuShowTxnTab = showTxnTab = function () {
      document.querySelectorAll('#paySubtabs button').forEach(function (b) {
        b.classList.toggle('active', b.getAttribute('data-tab') === 'pay-txns');
      });
      document.querySelectorAll('.page').forEach(function (pg) {
        pg.classList.toggle('active', pg.id === 'pg-pay-txns');
      });
      window._payuLoadEnable();
      window._payuLoadTxns();
    }
  }

  function boot() {
    if (document.getElementById('paySubtabs')) injectAdmin();
    if (document.getElementById('payuBox') || document.getElementById('payRequestBtn')) hookCustomer();
    try {
      var q = new URLSearchParams(location.search || '');
      if (q.get('tab') === 'pay-txns') {
        setTimeout(function () {
          try { if (typeof window._payuShowTxnTab === 'function') window._payuShowTxnTab(); } catch (e) {}
        }, 80);
      }
    } catch (eQ) {}
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else setTimeout(boot, 300);
})();
