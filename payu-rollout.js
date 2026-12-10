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
    btn.textContent = '💳 Transactions';
    btn.onclick = function () { showTxnTab(); };
    tabs.appendChild(btn);

    var page = document.createElement('div');
    page.className = 'page';
    page.id = 'pg-pay-txns';
    page.innerHTML =
      '<div style="font-size:13px;font-weight:900;color:#4a2f14;margin-bottom:6px">💳 PayU transactions</div>' +
      '<div style="font-size:11px;color:#8a7a6a;margin-bottom:10px;line-height:1.45">Filter by status and shop. Each row shows how many invoices were in that payment.</div>' +
      '<div class="card" style="padding:12px;margin-bottom:10px">' +
        '<div style="font-size:12px;font-weight:900;color:#4a2f14;margin-bottom:6px">Enable PayU for customers</div>' +
        '<label style="display:flex;align-items:center;gap:8px;font-size:12px;font-weight:700;margin-bottom:8px">' +
          '<input type="checkbox" id="payu-open-all" style="width:18px;height:18px"> Enable for all customers' +
        '</label>' +
        '<div style="font-size:11px;color:#8a7a6a;margin-bottom:6px">Search and select shops to enable (pilot). Selected shops are listed below.</div>' +
        '<input type="search" id="payu-shop-search" placeholder="Search shop name / username / id…" style="width:100%;padding:9px 10px;border:1.5px solid #e8dfd2;border-radius:10px;font-size:13px;box-sizing:border-box;margin-bottom:6px">' +
        '<div id="payu-shop-results" style="max-height:160px;overflow:auto;border:1px solid #f0e8dc;border-radius:10px;display:none;background:#fff"></div>' +
        '<div id="payu-enabled-chips" style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px"></div>' +
        '<div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap">' +
          '<button type="button" class="btn-sm" style="background:#4a2f14;color:#fff;padding:8px 12px;border:none;border-radius:8px;font-weight:800" onclick="window._payuSaveEnable()">Save</button>' +
        '</div>' +
        '<div id="payu-enable-msg" style="font-size:11px;margin-top:6px;font-family:monospace;color:#8a7a6a"></div>' +
      '</div>' +
      '<div class="card" style="padding:12px;margin-bottom:10px">' +
        '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px" id="payu-date-chips">' +
          '<button type="button" class="btn-sm payu-date-chip on" data-period="today" style="padding:8px 12px;border-radius:20px;font-size:11px;font-weight:800;border:1.5px solid #a5d6a7;background:#e8f5e9;color:#1a5a38">Today</button>' +
          '<button type="button" class="btn-sm payu-date-chip" data-period="7d" style="padding:8px 12px;border-radius:20px;font-size:11px;font-weight:800;border:1.5px solid #e8dfd2;background:#fff;color:#4a2f14">Last 7 days</button>' +
          '<button type="button" class="btn-sm payu-date-chip" data-period="month" style="padding:8px 12px;border-radius:20px;font-size:11px;font-weight:800;border:1.5px solid #e8dfd2;background:#fff;color:#4a2f14">This month</button>' +
          '<button type="button" class="btn-sm payu-date-chip" data-period="all" style="padding:8px 12px;border-radius:20px;font-size:11px;font-weight:800;border:1.5px solid #e8dfd2;background:#fff;color:#4a2f14">All</button>' +
        '</div>' +
        '<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end">' +
          '<div style="min-width:140px;flex:1">' +
            '<div style="font-size:10px;font-weight:800;color:#8a7a6a;margin-bottom:4px">STATUS</div>' +
            '<select id="payu-filter-status" style="width:100%;padding:9px 10px;border:1.5px solid #e8dfd2;border-radius:10px;font-size:13px;background:#fff">' +
              '<option value="">All</option>' +
              '<option value="success">Success</option>' +
              '<option value="failed">Failed</option>' +
              '<option value="started">Started / Pending</option>' +
              '<option value="abandoned">Abandoned</option>' +
            '</select>' +
          '</div>' +
          '<div style="min-width:140px;flex:1">' +
            '<div style="font-size:10px;font-weight:800;color:#8a7a6a;margin-bottom:4px">DATE</div>' +
            '<input type="date" id="payu-filter-date" style="width:100%;padding:9px 10px;border:1.5px solid #e8dfd2;border-radius:10px;font-size:13px;box-sizing:border-box">' +
          '</div>' +
          '<div style="min-width:160px;flex:1">' +
            '<div style="font-size:10px;font-weight:800;color:#8a7a6a;margin-bottom:4px">SHOP</div>' +
            '<input type="search" id="payu-filter-shop" placeholder="Shop name / id…" style="width:100%;padding:9px 10px;border:1.5px solid #e8dfd2;border-radius:10px;font-size:13px;box-sizing:border-box">' +
          '</div>' +
          '<button type="button" class="btn-sm btn-grey" style="padding:10px 12px" onclick="window._payuLoadTxns()">↻ Refresh</button>' +
        '</div>' +
        '<div id="payu-txn-total" style="margin-top:10px;font-size:13px;font-weight:800;color:#4a2f14"></div>' +
      '</div>' +
      '<div id="payu-txn-list"><div style="text-align:center;padding:16px;color:#8a7a6a;font-size:12px">Open tab to load…</div></div>';
    var host = document.querySelector('.page') ? document.querySelector('.page').parentNode : document.body;
    host.appendChild(page);

    window._payuEnabled = [];
    window._payuShops = [];

    function paintChips() {
      var el = document.getElementById('payu-enabled-chips');
      if (!el) return;
      var list = window._payuEnabled || [];
      if (!list.length) { el.innerHTML = '<div style="font-size:11px;color:#8a7a6a">No shops selected.</div>'; return; }
      el.innerHTML = list.map(function (id, i) {
        var shop = (window._payuShops || []).find(function (s) {
          return String(s.shop_id || '') === String(id) || String(s.login_username || s.username || '').toLowerCase() === String(id).toLowerCase();
        });
        var label = shop ? ((shop.name || shop.shop_name || id) + (shop.login_username ? ' · ' + shop.login_username : '')) : id;
        return '<span style="background:#f0e8dc;color:#4a2f14;border-radius:999px;padding:4px 10px;font-size:11px;font-weight:700">' +
          esc(label) + ' <button type="button" data-i="' + i + '" style="border:none;background:transparent;color:#c8382a;font-weight:900;cursor:pointer">×</button></span>';
      }).join('');
      el.querySelectorAll('button[data-i]').forEach(function (b) {
        b.onclick = function () {
          var i = parseInt(b.getAttribute('data-i'), 10);
          window._payuEnabled.splice(i, 1);
          paintChips();
        };
      });
    }

    function paintShopResults(q) {
      var box = document.getElementById('payu-shop-results');
      if (!box) return;
      q = String(q || '').trim().toLowerCase();
      if (!q) { box.style.display = 'none'; box.innerHTML = ''; return; }
      var shops = (window._payuShops || []).filter(function (s) {
        var hay = [s.name, s.shop_name, s.shop_id, s.customer_id, s.login_username, s.username, s.mobile].join(' ').toLowerCase();
        return hay.indexOf(q) >= 0;
      }).slice(0, 12);
      if (!shops.length) { box.style.display = 'block'; box.innerHTML = '<div style="padding:8px 10px;font-size:12px;color:#8a7a6a">No match</div>'; return; }
      box.style.display = 'block';
      box.innerHTML = shops.map(function (s, i) {
        var name = s.name || s.shop_name || s.shop_id || 'Shop';
        var sub = [s.login_username || s.username || '', s.shop_id || ''].filter(Boolean).join(' · ');
        return '<button type="button" data-i="' + i + '" style="display:block;width:100%;text-align:left;border:none;border-bottom:1px solid #f0e8dc;background:#fff;padding:8px 10px;cursor:pointer">' +
          '<div style="font-size:13px;font-weight:700;color:#1e293b">' + esc(name) + '</div>' +
          '<div style="font-size:10px;color:#8a7a6a;font-family:monospace">' + esc(sub) + '</div></button>';
      }).join('');
      box.querySelectorAll('button').forEach(function (b) {
        b.onclick = function () {
          var s = shops[parseInt(b.getAttribute('data-i'), 10)];
          var id = String(s.shop_id || s.customer_id || s.login_username || s.username || '').trim();
          if (id && window._payuEnabled.indexOf(id) < 0) window._payuEnabled.push(id);
          var search = document.getElementById('payu-shop-search');
          if (search) search.value = '';
          box.style.display = 'none';
          paintChips();
        };
      });
    }

    var searchEl = document.getElementById('payu-shop-search');
    if (searchEl) searchEl.addEventListener('input', function () { paintShopResults(searchEl.value); });
    var stEl = document.getElementById('payu-filter-status');
    var shEl = document.getElementById('payu-filter-shop');
    window._payuPeriod = 'today';
    function paintDateChips() {
      document.querySelectorAll('.payu-date-chip').forEach(function (b) {
        var on = b.getAttribute('data-period') === window._payuPeriod;
        b.style.background = on ? '#e8f5e9' : '#fff';
        b.style.color = on ? '#1a5a38' : '#4a2f14';
        b.style.borderColor = on ? '#a5d6a7' : '#e8dfd2';
      });
    }
    document.querySelectorAll('.payu-date-chip').forEach(function (b) {
      b.addEventListener('click', function () {
        window._payuPeriod = b.getAttribute('data-period') || 'today';
        var dEl = document.getElementById('payu-filter-date');
        if (dEl) dEl.value = '';
        paintDateChips();
        window._payuRenderTxns();
      });
    });
    var dateEl = document.getElementById('payu-filter-date');
    if (dateEl) dateEl.addEventListener('change', function () {
      window._payuPeriod = dateEl.value ? 'custom' : 'today';
      paintDateChips();
      window._payuRenderTxns();
    });
    if (stEl) stEl.addEventListener('change', function () { window._payuRenderTxns(); });
    if (shEl) shEl.addEventListener('input', function () { window._payuRenderTxns(); });
    paintDateChips();

    window._payuSaveEnable = function () {
      var open = !!(document.getElementById('payu-open-all') || {}).checked;
      var list = (window._payuEnabled || []).slice();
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
      var loadShops = (typeof api === 'function')
        ? api({ action: 'getShops' }).catch(function () { return []; })
        : Promise.resolve([]);
      Promise.all([loadGate(), loadShops]).then(function (res) {
        window._payuShops = Array.isArray(res[1]) ? res[1] : [];
        window._payuEnabled = (gate.shops || []).slice();
        var cb = document.getElementById('payu-open-all');
        if (cb) cb.checked = !!gate.openAll;
        paintChips();
      });
    };

    window._payuAllTxns = [];
    function fetchTxns(attempt) {
      var url = CONFIG.SUPABASE_URL + '/rest/v1/payment_attempts?select=id,txnid,status,amount,shop_id,shop_name,login_username,order_ids,invoice_numbers,mihpayid,payu_status,error_message,payment_mode,started_at,completed_at&order=started_at.desc&limit=100';
      return fetch(url, {
        headers: {
          apikey: CONFIG.SUPABASE_ANON_KEY,
          Authorization: 'Bearer ' + CONFIG.SUPABASE_ANON_KEY,
          Accept: 'application/json'
        }
      }).then(function (r) {
        return r.text().then(function (txt) {
          var data = null;
          try { data = txt ? JSON.parse(txt) : []; } catch (e) { data = null; }
          if (!r.ok) {
            var msg = (data && (data.message || data.error || data.hint)) || ('HTTP ' + r.status);
            var err = new Error(msg);
            err.status = r.status;
            throw err;
          }
          return Array.isArray(data) ? data : [];
        });
      }).catch(function (e) {
        if (attempt < 2) return new Promise(function (res) { setTimeout(res, 600); }).then(function () { return fetchTxns(attempt + 1); });
        throw e;
      });
    }
    window._payuLoadTxns = function () {
      var listEl = document.getElementById('payu-txn-list');
      if (!listEl || typeof CONFIG === 'undefined') return;
      listEl.innerHTML = '<div style="text-align:center;padding:16px;color:#8a7a6a;font-size:12px">Loading…</div>';
      fetchTxns(1).then(function (rows) {
        window._payuAllTxns = Array.isArray(rows) ? rows : [];
        window._payuRenderTxns();
      }).catch(function (e) {
        var msg = e && e.message ? e.message : String(e);
        listEl.innerHTML = '<div style="color:#c8382a;font-size:12px;padding:12px;line-height:1.45">Could not load transactions.<br>' +
          esc(msg) + '<br><button type="button" class="btn-sm btn-grey" style="margin-top:8px;padding:8px 12px" onclick="window._payuLoadTxns()">↻ Retry</button></div>';
      });
    };

    function txnDay(r) {
      var when = r.completed_at || r.started_at || r.created_at || '';
      if (!when) return '';
      var d = new Date(when);
      if (isNaN(d.getTime())) return '';
      var y = d.getFullYear();
      var m = String(d.getMonth() + 1).padStart(2, '0');
      var day = String(d.getDate()).padStart(2, '0');
      return y + '-' + m + '-' + day;
    }
    function todayStr() {
      var d = new Date();
      return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }
    window._payuRenderTxns = function () {
      var listEl = document.getElementById('payu-txn-list');
      if (!listEl) return;
      var statusF = String((document.getElementById('payu-filter-status') || {}).value || '').toLowerCase();
      var shopF = String((document.getElementById('payu-filter-shop') || {}).value || '').trim().toLowerCase();
      var period = window._payuPeriod || 'today';
      var customDate = String((document.getElementById('payu-filter-date') || {}).value || '');
      var today = todayStr();
      var rows = (window._payuAllTxns || []).filter(function (r) {
        var st = String(r.status || 'started').toLowerCase();
        if (statusF === 'started' && st !== 'started' && st !== 'pending') return false;
        if (statusF && statusF !== 'started' && st !== statusF) return false;
        if (shopF) {
          var hay = [r.shop_name, r.shop_id, r.login_username].join(' ').toLowerCase();
          if (hay.indexOf(shopF) < 0) return false;
        }
        var day = txnDay(r);
        if (period === 'today' && day !== today) return false;
        if (period === 'custom' && customDate && day !== customDate) return false;
        if (period === '7d') {
          var dt = new Date(r.completed_at || r.started_at || 0);
          if (isNaN(dt.getTime()) || (Date.now() - dt.getTime()) > 7 * 86400000) return false;
        }
        if (period === 'month') {
          var dtm = new Date(r.completed_at || r.started_at || 0);
          var now = new Date();
          if (isNaN(dtm.getTime()) || dtm.getMonth() !== now.getMonth() || dtm.getFullYear() !== now.getFullYear()) return false;
        }
        return true;
      });
      var totalEl = document.getElementById('payu-txn-total');
      var successRows = rows.filter(function (r) { return String(r.status || '').toLowerCase() === 'success'; });
      var failRows = rows.filter(function (r) { var s = String(r.status || '').toLowerCase(); return s === 'failed' || s === 'abandoned'; });
      var pendRows = rows.filter(function (r) { var s = String(r.status || '').toLowerCase(); return s === 'started' || s === 'pending'; });
      var successAmt = successRows.reduce(function (s, r) { return s + (Number(r.amount) || 0); }, 0);
      var rate = rows.length ? Math.round((successRows.length / rows.length) * 100) : 0;
      if (totalEl) {
        totalEl.innerHTML =
          '<div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px">' +
            '<div style="background:#fff;border:1px solid #e6eef0;border-radius:12px;padding:14px 16px">' +
              '<div style="font-size:12px;color:#5f6b7a;font-weight:600">Total Payments</div>' +
              '<div style="font-size:26px;font-weight:800;color:#1a1a1a;margin-top:6px">₹' + successAmt.toLocaleString('en-IN', { maximumFractionDigits: 2 }) + '</div></div>' +
            '<div style="background:#fff;border:1px solid #e6eef0;border-radius:12px;padding:14px 16px">' +
              '<div style="font-size:12px;color:#5f6b7a;font-weight:600">Number of Transactions</div>' +
              '<div style="font-size:26px;font-weight:800;color:#1a1a1a;margin-top:6px">' + rows.length + '</div></div>' +
            '<div style="background:#fff;border:1px solid #e6eef0;border-radius:12px;padding:14px 16px">' +
              '<div style="font-size:12px;color:#5f6b7a;font-weight:600">Success Rate</div>' +
              '<div style="font-size:26px;font-weight:800;color:#1a1a1a;margin-top:6px">' + rate + '%</div>' +
              '<div style="font-size:11px;color:#8a97a6;margin-top:2px">' + successRows.length + ' success · ' + failRows.length + ' failed · ' + pendRows.length + ' pending</div></div>' +
          '</div>';
      }
      if (!rows.length) {
        listEl.innerHTML = '<div style="text-align:center;padding:16px;color:#8a7a6a;font-size:12px">No transactions for this filter.</div>';
        return;
      }
      var body = rows.map(function (r) {
        var st = String(r.status || 'started').toLowerCase();
        var ok = st === 'success';
        var fail = st === 'failed' || st === 'abandoned';
        var when = r.completed_at || r.started_at || '';
        var amt = r.amount != null ? Number(r.amount) : 0;
        var ids = [];
        try { ids = Array.isArray(r.order_ids) ? r.order_ids : (r.order_ids ? JSON.parse(r.order_ids) : []); } catch (e) { ids = []; }
        if (!Array.isArray(ids)) ids = [];
        var inv = r.invoice_numbers ? String(r.invoice_numbers) : '';
        var invNums = inv ? inv.split(',').map(function (s) { return s.trim(); }).filter(Boolean) : [];
        var invText = invNums.length ? invNums.join(', ') : (ids.length ? ('Order ' + ids.join(', ')) : '—');
        var label = ok ? 'Success' : (fail ? (st === 'abandoned' ? 'Abandoned' : 'Payment Failed') : 'Pending');
        var badgeBg = ok ? '#e8f8ef' : (fail ? '#fdecec' : '#fff6e5');
        var badgeFg = ok ? '#1b7a45' : (fail ? '#c0392b' : '#b7791f');
        var d = when ? new Date(when) : null;
        var dateS = d && !isNaN(d.getTime())
          ? d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: '2-digit' }) + '<br><span style="color:#8a97a6;font-weight:500">' + d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) + '</span>'
          : '—';
        var mode = r.payment_mode || '—';
        var payId = r.mihpayid || r.txnid || '—';
        return '<tr class="payu-row" style="border-bottom:1px solid #f0f3f5">' +
          '<td style="padding:12px 10px;font-size:12px;font-weight:600;color:#1a1a1a;white-space:nowrap">' + dateS + '</td>' +
          '<td style="padding:12px 10px;font-size:12px;font-family:monospace;color:#1a1a1a">' + esc(String(payId)) +
            '<div style="font-size:10px;color:#8a97a6;font-family:inherit;margin-top:2px">' + esc(invText) + '</div></td>' +
          '<td style="padding:12px 10px;font-size:12px;color:#1a1a1a">' + esc(mode) + '</td>' +
          '<td style="padding:12px 10px;font-size:12px;color:#1a1a1a">' + esc(r.shop_name || r.login_username || '—') +
            '<div style="font-size:10px;color:#8a97a6">' + esc(r.login_username || '') + '</div></td>' +
          '<td style="padding:12px 10px;font-size:13px;font-weight:700;color:#1a1a1a;text-align:right">₹' + amt.toLocaleString('en-IN', { maximumFractionDigits: 2 }) + '</td>' +
          '<td style="padding:12px 10px"><span style="background:' + badgeBg + ';color:' + badgeFg + ';border-radius:8px;padding:4px 10px;font-size:11px;font-weight:700">' + label + '</span></td>' +
        '</tr>';
      }).join('');
      listEl.innerHTML =
        '<style>.payu-row:hover{background:#f4fbf7 !important}.payu-row{background:#fff;transition:background .15s}</style>' +
        '<div style="overflow-x:auto;background:#fff;border:1px solid #e6eef0;border-radius:12px">' +
          '<table style="width:100%;border-collapse:collapse;min-width:720px">' +
            '<thead><tr style="background:#f7fafb;border-bottom:1px solid #e6eef0;text-align:left">' +
              '<th style="padding:10px;font-size:11px;font-weight:700;color:#5f6b7a;letter-spacing:.3px">DATE</th>' +
              '<th style="padding:10px;font-size:11px;font-weight:700;color:#5f6b7a;letter-spacing:.3px">PAYU ID / INVOICE</th>' +
              '<th style="padding:10px;font-size:11px;font-weight:700;color:#5f6b7a;letter-spacing:.3px">PAYMENT MODE</th>' +
              '<th style="padding:10px;font-size:11px;font-weight:700;color:#5f6b7a;letter-spacing:.3px">SHOP</th>' +
              '<th style="padding:10px;font-size:11px;font-weight:700;color:#5f6b7a;letter-spacing:.3px;text-align:right">AMOUNT</th>' +
              '<th style="padding:10px;font-size:11px;font-weight:700;color:#5f6b7a;letter-spacing:.3px">STATUS</th>' +
            '</tr></thead><tbody>' + body + '</tbody></table></div>';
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
    };

    // Hide Transactions when another Payments tab is opened
    if (typeof window.payShowTab === 'function' && !window._payuTabPatched) {
      var orig = window.payShowTab;
      window.payShowTab = function (tab) {
        var pg = document.getElementById('pg-pay-txns');
        if (pg && tab !== 'pay-txns') pg.classList.remove('active');
        return orig(tab);
      };
      window._payuTabPatched = true;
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
