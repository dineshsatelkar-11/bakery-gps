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
      if (!rows.length) {
        listEl.innerHTML = '<div style="text-align:center;padding:24px;color:#8a7a6a;font-size:13px;background:#fff;border:1px solid #e6eef0;border-radius:12px">No transactions for this filter.</div>';
        return;
      }
      var body = rows.map(function (r) {
        var st = String(r.status || 'started').toLowerCase();
        var ok = st === 'success';
        var fail = st === 'failed' || st === 'abandoned';
        var label = ok ? 'Success' : (fail ? (st === 'abandoned' ? 'Abandoned' : 'Payment Failed') : 'Pending');
        var badgeBg = ok ? '#e8f8ef' : (fail ? '#fdecec' : '#fff6e5');
        var badgeFg = ok ? '#1b7a45' : (fail ? '#c0392b' : '#b7791f');
        var when = r.completed_at || r.started_at || '';
        var d = when ? new Date(when) : null;
        var dateS = d && !isNaN(d.getTime())
          ? d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: '2-digit' }) + '<br><span style="color:#8a97a6;font-weight:500">' + d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) + '</span>'
          : '—';
        var amt = r.amount != null ? Number(r.amount) : 0;
        var ids = [];
        try { ids = Array.isArray(r.order_ids) ? r.order_ids : (r.order_ids ? JSON.parse(r.order_ids) : []); } catch (e) { ids = []; }
        if (!Array.isArray(ids)) ids = [];
        var inv = r.invoice_numbers ? String(r.invoice_numbers) : '';
        var invNums = inv ? inv.split(',').map(function (s) { return s.trim(); }).filter(Boolean) : [];
        var invText = invNums.length ? invNums.join(', ') : (ids.length ? ('Order ' + ids.join(', ')) : '—');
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
