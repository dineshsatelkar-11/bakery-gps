
function normalizeProducts(list) {
  return (Array.isArray(list) ? list : []).map(function(row) {
    var pid = row.product_id != null && row.product_id !== '' ? row.product_id : row.id;
    row.product_id = String(pid || '').trim();
    return row;
  }).filter(function(row) { return !!row.product_id; });
}

// ─────────────────────────────────────────────
// BAKED GPS — Supabase API wrapper
// Maintains the same api(params) / apiPost(body) interface
// that all HTML files already use, so no logic changes needed there.
// ─────────────────────────────────────────────

(function () {
  var BASE = CONFIG.SUPABASE_URL + '/rest/v1';
  var KEY  = CONFIG.SUPABASE_ANON_KEY;

  function hdrs(extra) {
    var h = {
      'apikey': KEY,
      'Authorization': 'Bearer ' + KEY,
      'Content-Type': 'application/json'
    };
    if (extra) Object.assign(h, extra);
    return h;
  }

  // Build a Supabase filter query string from a plain object.
  // { driver: 'Bharat', date: '2024-01-01' }  →  "driver=eq.Bharat&date=eq.2024-01-01"
  function filters(obj) {
    return Object.entries(obj).map(function (kv) {
      return encodeURIComponent(kv[0]) + '=eq.' + encodeURIComponent(kv[1]);
    }).join('&');
  }

  /** Classify push endpoint / UA as phone | tablet | desktop */
  function _inferDeviceType(ua, endpoint) {
    var s = String(ua || '').toLowerCase();
    var ep = String(endpoint || '').toLowerCase();
    if (/ipad|tablet|kindle|playbook|silk|(android(?!.*mobile))/.test(s)) return 'tablet';
    if (/mobi|iphone|ipod|android.*mobile|windows phone|opera mini|iemobile/.test(s)) return 'phone';
    if (/web\.push\.apple\.com|push\.apple\.com/.test(ep)) return 'phone';
    if (/fcm\.googleapis|android\.googleapis|wns2-.*notify\.windows\.com/.test(ep)) {
      // FCM is often Android phone; still phone-ish for bakery use
      if (/windows|macintosh|linux|cros|x11/.test(s) && !/mobi|android/.test(s)) return 'desktop';
      if (!s) return 'phone';
    }
    if (/windows|macintosh|linux|cros|x11/.test(s) && !/mobi|android/.test(s)) return 'desktop';
    if (s) return 'desktop';
    return 'unknown';
  }

  function sbGet(table, where, order, select) {
    var url = BASE + '/' + table + '?select=' + (select || '*');
    if (where && Object.keys(where).length) url += '&' + filters(where);
    if (order) url += '&order=' + order;
    return fetch(url, { headers: hdrs() })
      .then(function (r) { return r.ok ? r.json() : []; })
      .catch(function () { return []; });
  }

  // Fetches ALL rows by paginating in batches of 1000.
  // Needed for large tables (Supabase default max is 1000 rows per request).
  function fetchAll(table, where, order, select) {
    var PAGE = 1000;
    var results = [];

    function nextPage(offset) {
      var url = BASE + '/' + table + '?select=' + (select || '*');
      if (where && Object.keys(where).length) url += '&' + filters(where);
      if (order) url += '&order=' + order;
      url += '&limit=' + PAGE + '&offset=' + offset;
      return fetch(url, { headers: hdrs() })
        .then(function (r) { return r.ok ? r.json() : []; })
        .then(function (page) {
          results = results.concat(page);
          // If a full page came back there may be more
          if (page.length === PAGE) return nextPage(offset + PAGE);
          return results;
        })
        .catch(function () { return results; });
    }

    return nextPage(0);
  }

  function sbPost(table, body, prefer) {
    return fetch(BASE + '/' + table, {
      method: 'POST',
      headers: hdrs({ 'Prefer': prefer || 'return=minimal' }),
      body: JSON.stringify(body)
    })
    .then(function (r) {
      return r.ok ? { ok: true } : r.json().then(function (e) { return { ok: false, error: e.message || 'Error' }; });
    })
    .catch(function () { return { ok: false, error: 'Network error' }; });
  }

  function sbPatch(table, where, body) {
    var url = BASE + '/' + table + '?' + filters(where);
    // Drop undefined keys so callers can omit fields (e.g. Zoho must not wipe assigned_driver)
    var clean = {};
    if (body && typeof body === 'object') {
      Object.keys(body).forEach(function(k){
        if (body[k] !== undefined) clean[k] = body[k];
      });
    }
    return fetch(url, {
      method: 'PATCH',
      headers: hdrs({ 'Prefer': 'return=minimal' }),
      body: JSON.stringify(clean)
    })
    .then(function (r) {
      return r.ok ? { ok: true } : r.json().then(function (e) { return { ok: false, error: e.message || 'Error' }; });
    })
    .catch(function () { return { ok: false, error: 'Network error' }; });
  }

  function sbDelete(table, where) {
    return fetch(BASE + '/' + table + '?' + filters(where), {
      method: 'DELETE',
      headers: hdrs({ 'Prefer': 'return=minimal' })
    })
    .then(function (r) {
      if (r.ok) return { ok: true };
      return r.json()
        .then(function (e) { return { ok: false, error: e.message || e.hint || e.details || 'Delete failed' }; })
        .catch(function () { return { ok: false, error: 'Delete failed (HTTP ' + r.status + ')' }; });
    })
    .catch(function () { return { ok: false, error: 'Network error' }; });
  }

  // Upsert: insert or update on unique conflict columns (comma-separated string).
  function sbUpsert(table, body, onConflict) {
    return fetch(BASE + '/' + table + '?on_conflict=' + onConflict, {
      method: 'POST',
      headers: hdrs({ 'Prefer': 'resolution=merge-duplicates,return=minimal' }),
      body: JSON.stringify(body)
    })
    .then(function (r) {
      return r.ok ? { ok: true } : r.json().then(function (e) { return { ok: false, error: e.message || 'Error' }; });
    })
    .catch(function () { return { ok: false, error: 'Network error' }; });
  }

  // ── GET handler ──────────────────────────────────────────────────────────────
  /** Block place/update order if shop is in order_blocked_shops or global unpaid block */
  function _checkShopOrderBlock(shopId) {
    if (!shopId) return Promise.resolve({ blocked: false });
    var sid = String(shopId).trim();
    function _settingRow(res) {
      if (!res) return null;
      if (Array.isArray(res)) return res[0] || null;
      if (res.value != null) return res;
      return null;
    }
    function _truthySetting(row) {
      if (!row) return false;
      var v = String(row.value != null ? row.value : '').trim().toLowerCase();
      return v === 'true' || v === '1' || v === 'yes' || v === 'on';
    }
    function _unpaidDueFromRows(rows) {
      rows = Array.isArray(rows) ? rows : [];
      var due = 0;
      rows.forEach(function(o) {
        var st = String(o.payment_status || '').toLowerCase().replace(/\s+/g, '_');
        if (st === 'paid' || st === 'void' || st === 'cancelled' || st === 'canceled') return;
        // Ignore pure drafts (not yet sent) and challans — same as customer Pay / client hold
        var zs = String(o.zoho_invoice_status || '').toLowerCase().replace(/\s+/g, '_');
        if (zs === 'draft' || zs === 'pending_approval') return;
        var dt = String(o.zoho_doc_type || o.doc_type || '').toLowerCase().replace(/\s+/g, '_');
        if (dt.indexOf('challan') >= 0 || dt === 'dc' || dt === 'delivery_challan') return;
        // Need some invoice amount signal
        if (!(o.zoho_invoice_id || o.zoho_invoice_number || o.invoice_total != null || o.balance_due != null)) return;
        var d = o.balance_due != null ? parseFloat(o.balance_due) : parseFloat(o.invoice_total);
        if (!isNaN(d) && d > 0.01) due += d;
      });
      return due;
    }
    function _fetchOrdersForIds(ids) {
      var uniq = [];
      (ids || []).forEach(function(id) {
        id = String(id || '').trim();
        if (id && uniq.indexOf(id) < 0) uniq.push(id);
      });
      if (!uniq.length) return Promise.resolve([]);
      // Query each shop_id variant (orders may be keyed by shop_id or customer_id)
      return Promise.all(uniq.map(function(id) {
        var url = BASE + '/customer_orders?select=id,shop_id,payment_status,balance_due,invoice_total,zoho_invoice_status,zoho_doc_type,zoho_invoice_id,zoho_invoice_number&shop_id=eq.' + encodeURIComponent(id) + '&order=created_at.desc&limit=200';
        return fetch(url, { headers: hdrs() }).then(function(r){ return r.ok ? r.json() : []; }).catch(function(){ return []; });
      })).then(function(parts) {
        var seen = {};
        var all = [];
        parts.forEach(function(rows) {
          (rows || []).forEach(function(o) {
            var k = String(o.id);
            if (seen[k]) return;
            seen[k] = 1;
            all.push(o);
          });
        });
        return all;
      });
    }
    return Promise.all([
      sbGet('settings', { key: 'order_blocked_shops' }).catch(function(){ return []; }),
      sbGet('settings', { key: 'block_orders_when_unpaid' }).catch(function(){ return []; }),
      sbGet('shops', { shop_id: sid }).catch(function(){ return []; }),
      sbGet('shops', { customer_id: sid }).catch(function(){ return []; })
    ]).then(function(res) {
      var blockedRow = _settingRow(res[0]);
      var allRow = _settingRow(res[1]);
      var shop = (Array.isArray(res[2]) && res[2][0]) || (Array.isArray(res[3]) && res[3][0]) || null;
      var list = [];
      try {
        var raw = blockedRow ? String(blockedRow.value || '') : '[]';
        list = JSON.parse(raw || '[]');
      } catch (e) { list = []; }
      if (!Array.isArray(list)) list = [];
      var listNorm = list.map(function(x){ return String(x).trim(); }).filter(Boolean);
      // Match shop_id OR customer_id (admin may block either)
      var alts = [sid];
      if (shop) {
        if (shop.shop_id) alts.push(String(shop.shop_id).trim());
        if (shop.customer_id) alts.push(String(shop.customer_id).trim());
      }
      var hit = listNorm.some(function(bx) {
        return alts.some(function(a) {
          return a === bx || String(a).toLowerCase() === String(bx).toLowerCase();
        });
      });
      if (hit) {
        return { blocked: true, reason: 'This shop is blocked from placing orders. Clear dues with the bakery.' };
      }
      var blockAll = _truthySetting(allRow);
      if (!blockAll) return { blocked: false };
      // Global unpaid block — resolve all id aliases for this shop
      return _fetchOrdersForIds(alts).then(function(rows) {
        var due = _unpaidDueFromRows(rows);
        if (due > 0.01) {
          return { blocked: true, reason: 'Ordering on hold — unpaid balance ₹' + due.toFixed(0) + '. Pay from the Pay tab.' };
        }
        return { blocked: false };
      }).catch(function(){
        // Fail closed when global block is ON and lookup fails — safer than allowing orders
        return { blocked: true, reason: 'Ordering temporarily on hold — could not verify payment status. Try again or pay from the Pay tab.' };
      });
    }).catch(function(){
      // Network/settings failure: do not block (avoid locking everyone if settings API down)
      return { blocked: false };
    });
  }

  // ── IST calendar dates (Asia/Kolkata) ───────────────────────────────────────
  // Customer phones with wrong clock/timezone were saving delivery_date as
  // "today" instead of bakery tomorrow. Always derive from UTC + IST, never
  // from the device's local calendar.
  function _pad2(n) { return String(n).padStart(2, '0'); }
  function _istYmd(offsetDays) {
    var ms = Date.now() + (5.5 * 60 * 60 * 1000) + ((offsetDays || 0) * 24 * 60 * 60 * 1000);
    var d = new Date(ms);
    return d.getUTCFullYear() + '-' + _pad2(d.getUTCMonth() + 1) + '-' + _pad2(d.getUTCDate());
  }
  function _istTodayStr() { return _istYmd(0); }
  function _istTomorrowStr() { return _istYmd(1); }

  // Global order window (admin Notify → Open/Close Orders). Missing setting = open (matches client).
  function _checkOrdersOpen() {
    return sbGet('settings', { key: 'order_enabled' }).then(function(rows) {
      var row = Array.isArray(rows) && rows[0] ? rows[0] : null;
      var enabled = !row || String(row.value) !== 'false';
      if (!enabled) {
        return {
          open: false,
          reason: 'Orders are currently closed. Please try again when orders reopen.'
        };
      }
      return { open: true };
    }).catch(function() {
      // Settings unreachable — allow (same default as missing key) so a DB blip does not hard-stop ordering
      return { open: true };
    });
  }

  window.api = function (p) {

    switch (p.action) {

      case 'getShops': {
        // Single shop by shop_id (customer session refresh)
        if (p.shop_id)  return sbGet('shops', { shop_id: p.shop_id });
        if (p.brand)    return sbGet('shops', { brand: p.brand }, 'name');
        // Driver app passes driverId (preferred) or falls back to name string
        if (p.driverId) return sbGet('shops', { assigned_driver_id: p.driverId }, 'name');
        if (p.driver)   return sbGet('shops', { assigned_driver: p.driver }, 'name');
        // Admin: paginated fetch of all shops
        return fetchAll('shops', {}, 'name');
      }

      case 'getOrders': {
        var where = { date: p.date };
        if (p.driver) where.driver = p.driver;
        return sbGet('orders', where, 'shop_name');
      }

      // Queue: fetch all orders for the date, caller filters unassigned
      case 'getQueueOrders':
        return sbGet('orders', { date: p.date }, 'shop_name');

         case 'checkDcNums': {
           // Full order fields so caller can detect updates on re-import
           var inList = p.dc_nums.map(function(n){ return encodeURIComponent(n); }).join(',');
           var url = BASE + '/orders?select=order_id,dc_num,items,qty,item_ids,driver,shop_id,customer_id,shop_name,date,note&dc_num=in.(' + inList + ')';
           return fetch(url, { headers: hdrs() })
             .then(function(r){ return r.ok ? r.json() : []; })
             .catch(function(){ return []; });
         }

      case 'getDeliveries': {
        var where = { date: p.date };
        if (p.driver) where.driver = p.driver;
        return sbGet('deliveries', where);
      }

      case 'getRoutes': {
        var where = { date: p.date };
        if (p.driver) where.driver = p.driver;
        return sbGet('routes', where);
      }

      case 'getProducts':
        if (p.group_id) {
          var gidInt = parseInt(p.group_id);
          // Try junction table RPC first; fall back to direct group_id column if RPC missing
          return fetch(BASE.replace('/rest/v1','') + '/rest/v1/rpc/get_products_for_group', {
            method: 'POST', headers: hdrs(),
            body: JSON.stringify({ p_group_id: gidInt })
          }).then(function(r){
            if (r.ok) return r.json();
            // RPC not available — fall back to old group_id column
            return fetch(BASE + '/products?group_id=eq.' + gidInt + '&active=eq.true&order=category,name', {
              headers: hdrs()
            }).then(function(r2){ return r2.ok ? r2.json() : []; });
          }).catch(function(){
            return fetch(BASE + '/products?group_id=eq.' + gidInt + '&active=eq.true&order=category,name', {
              headers: hdrs()
            }).then(function(r2){ return r2.ok ? r2.json() : []; }).catch(function(){ return []; });
          });
        }
        return sbGet('products', {}, 'name');

      case 'getProductGroups':
        return sbGet('product_groups', {}, 'name');

      // Get product IDs belonging to a group (for admin group editor)
      case 'getGroupProductIds':
        return fetch(BASE.replace('/rest/v1','') + '/rest/v1/rpc/get_group_product_ids', {
          method: 'POST', headers: hdrs(),
          body: JSON.stringify({ p_group_id: parseInt(p.group_id) })
        }).then(function(r){ return r.ok ? r.json() : []; }).catch(function(){ return []; });

      // Get member counts for all groups {group_id, cnt}[]
      case 'getGroupMemberCounts':
        return fetch(BASE.replace('/rest/v1','') + '/rest/v1/rpc/get_group_member_counts', {
          method: 'POST', headers: hdrs(), body: JSON.stringify({})
        }).then(function(r){ return r.ok ? r.json() : []; }).catch(function(){ return []; });

      case 'getProductsByGroup': {
        var url = BASE + '/products?active=eq.true&order=category,name';
        if (p.group_id) url += '&group_id=eq.' + encodeURIComponent(p.group_id);
        return fetch(url, { headers: hdrs() })
          .then(function(r){ return r.ok ? r.json() : []; })
          .catch(function(){ return []; });
      }

      // Check if username / mobile exists (no password) — for clearer login errors
      case 'lookupLoginUser': {
        var u = String(p.username || '').trim();
        if (!u) return Promise.resolve({ found: false, type: null });
        var results = [];
        function addShop(rows, type) {
          (Array.isArray(rows) ? rows : []).forEach(function(r) {
            if (r && (r.shop_id || r.name)) results.push({ type: type || 'customer', shop_id: r.shop_id, name: r.name || r.login_username || '' });
          });
        }
        var q1 = BASE + '/shops?login_username=eq.' + encodeURIComponent(u) + '&select=shop_id,name,login_username&limit=3';
        return fetch(q1, { headers: hdrs() })
          .then(function(r){ return r.ok ? r.json() : []; })
          .then(function(rows){
            addShop(rows, 'customer');
            // mobile last-10 digits match
            var digits = u.replace(/\D/g, '');
            if (digits.length >= 10) {
              var ten = digits.slice(-10);
              var q2 = BASE + '/shops?mobile=like.*' + encodeURIComponent(ten) + '&select=shop_id,name,login_username,mobile&limit=5';
              return fetch(q2, { headers: hdrs() }).then(function(r2){ return r2.ok ? r2.json() : []; });
            }
            return [];
          })
          .then(function(rows2){
            addShop(rows2, 'customer');
            if (results.length) return { found: true, type: 'customer', name: results[0].name, shop_id: results[0].shop_id };
            return { found: false, type: null };
          })
          .catch(function(){ return { found: false, type: null }; });
      }

      case 'customerLogin':
        return fetch(BASE.replace('/rest/v1','') + '/rest/v1/rpc/customer_login', {
          method: 'POST', headers: hdrs(),
          body: JSON.stringify({ p_username: p.username, p_password: p.password })
        }).then(function(r){ return r.ok ? r.json() : []; }).catch(function(){ return []; });

      case 'getCustomerOrders': {
        // Optional p.select, p.customer_claimed_paid, p.payment_status_not_in / payment_status_in,
        // p.has_zoho_doc, p.offset — default select=* for existing callers
        var sel = (p.select && String(p.select).trim()) ? String(p.select).trim() : '*';
        var url = BASE + '/customer_orders?select=' + encodeURIComponent(sel) + '&order=created_at.desc';
        if (p.status)         url += '&status=eq.'         + encodeURIComponent(p.status);
        if (p.shop_id)        url += '&shop_id=eq.'        + encodeURIComponent(p.shop_id);
        if (p.delivery_date)  url += '&delivery_date=eq.'  + encodeURIComponent(p.delivery_date);
        // Date range filters for business analysis (delivery_date)
        if (p.delivery_date_gte) url += '&delivery_date=gte.' + encodeURIComponent(p.delivery_date_gte);
        if (p.delivery_date_lte) url += '&delivery_date=lte.' + encodeURIComponent(p.delivery_date_lte);
        if (p.statuses && p.statuses.length)
          url += '&status=in.(' + p.statuses.map(encodeURIComponent).join(',') + ')';
        if (p.status_neq)     url += '&status=neq.'        + encodeURIComponent(p.status_neq);
        if (p.customer_claimed_paid === true || p.customer_claimed_paid === 'true')
          url += '&customer_claimed_paid=eq.true';
        if (p.payment_status_in && p.payment_status_in.length)
          url += '&payment_status=in.(' + p.payment_status_in.map(encodeURIComponent).join(',') + ')';
        if (p.payment_status_not_in && p.payment_status_not_in.length)
          url += '&payment_status=not.in.(' + p.payment_status_not_in.map(encodeURIComponent).join(',') + ')';
        // Prefer rows that have a Zoho doc / invoice number (payments desk)
        if (p.has_zoho_doc === true || p.has_zoho_doc === 'true')
          url += '&or=(zoho_invoice_number.not.is.null,zoho_invoice_id.not.is.null,balance_due.not.is.null,payment_status.not.is.null)';
        if (p.limit)  url += '&limit='  + parseInt(p.limit, 10);
        if (p.offset) url += '&offset=' + parseInt(p.offset, 10);
        return fetch(url, { headers: hdrs() })
          .then(function(r){ return r.ok ? r.json() : []; })
          .catch(function(){ return []; });
      }

      case 'getDrivers':
        // Uses RPC so password column is never sent over the wire
        return fetch(BASE.replace('/rest/v1','') + '/rest/v1/rpc/get_drivers_public', {
          method: 'POST', headers: hdrs(), body: JSON.stringify({})
        }).then(function(r){ return r.ok ? r.json() : []; }).catch(function(){ return []; });

      case 'getStaff':
        // Include password so admin can view/share staff logins (same as customer logins)
        return fetch(BASE + '/staff?select=*&order=name', { headers: hdrs() })
          .then(function(r){ return r.ok ? r.json() : []; })
          .catch(function(){ return []; });

      case 'driverLogin':
        return fetch(BASE.replace('/rest/v1','') + '/rest/v1/rpc/driver_login', {
          method: 'POST', headers: hdrs(),
          body: JSON.stringify({ p_name: p.name, p_password: p.password })
        }).then(function(r){ return r.ok ? r.json() : []; }).catch(function(){ return []; });

      case 'staffLogin':
        return fetch(BASE.replace('/rest/v1','') + '/rest/v1/rpc/staff_login', {
          method: 'POST', headers: hdrs(),
          body: JSON.stringify({ p_name: p.name, p_password: p.password })
        }).then(function(r){ return r.ok ? r.json() : []; }).catch(function(){ return []; });


      case 'getShopByMobile': {
        // Use LIKE *digits to match any stored format (+91, 91, ', etc.)
        var url = BASE + '/shops?mobile=like.*' + encodeURIComponent(p.digits) + '&limit=5';
        return fetch(url, { headers: hdrs() })
          .then(function(r){ return r.ok ? r.json() : []; })
          .catch(function(){ return []; });
      }

      case 'getLatestDate': {
        // Returns the most recent date that has data in a given table
        var url = BASE + '/' + p.table + '?select=date&order=date.desc&limit=1';
        if (p.driver) url += '&driver=eq.' + encodeURIComponent(p.driver);
        return fetch(url, { headers: hdrs() })
          .then(function(r){ return r.ok ? r.json() : []; })
          .then(function(rows){ return (rows && rows.length && rows[0].date) ? rows[0].date : null; })
          .catch(function(){ return null; });
      }

         case 'getShopDeliveryHistory': {
           // Last N days of deliveries for a specific shop
           var days = p.days || 7;
           var since = new Date();
           since.setDate(since.getDate() - days);
           var sinceDate = since.toISOString().slice(0, 10);
           // Higher limit for longer ranges (customer history uses days:90)
           var lim = Math.min(Math.max(days * 2, 14), 200);
           var url = BASE + '/deliveries?shop_id=eq.' + encodeURIComponent(p.shop_id) +
                     '&date=gte.' + encodeURIComponent(sinceDate) +
                     '&select=date,time,driver&order=date.desc&limit=' + lim;
           return fetch(url, { headers: hdrs() })
             .then(function(r){ return r.ok ? r.json() : []; })
             .catch(function(){ return []; });
         }

               // Past orders for one shop (items/qty) — used by customer History tab
               case 'getShopOrdersHistory': {
                 var days = p.days || 90;
                 var since = new Date();
                 since.setDate(since.getDate() - days);
                 var sinceDate = since.toISOString().slice(0, 10);
                 var lim = Math.min(Math.max(days * 2, 30), 200);
                 var url = BASE + '/orders?shop_id=eq.' + encodeURIComponent(p.shop_id) +
                           '&date=gte.' + encodeURIComponent(sinceDate) +
                           '&select=date,items,qty,driver,note,shop_name&order=date.desc&limit=' + lim;
                 return fetch(url, { headers: hdrs() })
                   .then(function(r){ return r.ok ? r.json() : []; })
                   .catch(function(){ return []; });
               }

      case 'getDeliveriesHistory': {
        // Fetch last N days of deliveries for historical route analysis
        var days = p.days || 30;
        var since = new Date();
        since.setDate(since.getDate() - days);
        var sinceDate = since.toISOString().slice(0, 10);
        var url = BASE + '/deliveries?driver=eq.' + encodeURIComponent(p.driver) +
                  '&date=gte.' + encodeURIComponent(sinceDate) +
                  '&select=shop_id,date,time&order=date.desc,time.asc&limit=2000';
        return fetch(url, { headers: hdrs() })
          .then(function(r){ return r.ok ? r.json() : []; })
          .catch(function(){ return []; });
      }

      case 'getOrdersDateRange': {
        var days = p.days || 30;
        var since = new Date();
        since.setDate(since.getDate() - days);
        var sinceDate = since.toISOString().slice(0, 10);
        var url = BASE + '/orders?select=date&date=gte.' + encodeURIComponent(sinceDate) + '&limit=10000';
        return fetch(url, { headers: hdrs() })
          .then(function(r){ return r.ok ? r.json() : []; })
          .catch(function(){ return []; });
      }

      case 'getNotifications': {
        // Last 7 days (read + unread). Unread-only made the panel look "broken" after Mark all read.
        var since = new Date();
        since.setDate(since.getDate() - 7);
        var sinceIso = since.toISOString();
        var url = BASE + '/notifications?driver_name=eq.' + encodeURIComponent(p.driver) +
                  '&created_at=gte.' + encodeURIComponent(sinceIso) +
                  '&order=created_at.desc&limit=100';
        return fetch(url, { headers: hdrs() })
          .then(function(r){ return r.ok ? r.json() : []; })
          .catch(function(){ return []; });
      }

      case 'getOrdersHistory': {
        // Last N days orders (excluding today) for spike detection
        var days = p.days || 7;
        var since = new Date();
        since.setDate(since.getDate() - days);
        var sinceDate = since.toISOString().slice(0, 10);
        var url = BASE + '/orders?select=shop_id,qty,date&date=gte.' + encodeURIComponent(sinceDate) +
                  '&order=date.desc&limit=5000';
        return fetch(url, { headers: hdrs() })
          .then(function(r){ return r.ok ? r.json() : []; })
          .catch(function(){ return []; });
      }

      case 'getSetting':
        return sbGet('settings', {key: p.key})
          .then(function(rows){ return rows&&rows.length ? rows[0] : null; });

      // All web-push subscriptions (customers shop_id, admin keys)
      case 'getPushSubscriptions':
        return fetch(BASE + '/push_subscriptions?select=shop_id,endpoint,created_at,user_agent,device_type,enabled&order=shop_id,created_at', { headers: hdrs() })
          .then(function(r){
            if (r.ok) return r.json();
            // Fallback if optional columns missing
            return fetch(BASE + '/push_subscriptions?select=shop_id,endpoint,created_at,user_agent,device_type&order=shop_id,created_at', { headers: hdrs() })
              .then(function(r2){
                if (r2.ok) return r2.json();
                return fetch(BASE + '/push_subscriptions?select=shop_id,endpoint,created_at&order=shop_id', { headers: hdrs() })
                  .then(function(r3){ return r3.ok ? r3.json() : []; });
              });
          })
          .catch(function(){ return []; });

      case 'getCustomerNotifications': {
        // Last 7 days — both read and unread so customer can open history
        var cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
        var url = BASE + '/customer_notifications?shop_id=eq.' + encodeURIComponent(p.shop_id) +
          '&created_at=gte.' + encodeURIComponent(cutoff) +
          '&order=created_at.desc&limit=50';
        return fetch(url, { headers: hdrs() })
          .then(function (r) { return r.ok ? r.json() : []; })
          .catch(function () { return []; });
      }

      case 'getCrateLogs': {
        var where = {};
        if (p.date)   where.date   = p.date;
        if (p.driver) where.driver = p.driver;
        return sbGet('crate_logs', where, 'date.desc,driver');
      }

      // ── 🧂 INGREDIENTS ───────────────────────────────────────────────────────
      case 'getIngredients':
        return sbGet('ingredients', {}, 'name');

      // ── 📋 RECIPES ───────────────────────────────────────────────────────────
      case 'getRecipes':
        // Returns all recipe lines; JS groups them by product_id client-side
        return sbGet('product_recipes', {}, 'product_id,ingredient_name');

      // ── 📦 INVENTORY (raw materials) ─────────────────────────────────────────
      case 'getInventory':
        return sbGet('ingredients', {}, 'name');

      case 'getStockMovements': {
        var smLimit = parseInt(p.limit, 10) || 100;
        var smUrl = BASE + '/stock_movements?select=*&order=created_at.desc&limit=' + smLimit;
        if (p.ingredient_id) smUrl += '&ingredient_id=eq.' + encodeURIComponent(p.ingredient_id);
        if (p.movement_type) smUrl += '&movement_type=eq.' + encodeURIComponent(p.movement_type);
        if (p.ref_type) smUrl += '&ref_type=eq.' + encodeURIComponent(p.ref_type);
        if (p.ref_id) smUrl += '&ref_id=eq.' + encodeURIComponent(p.ref_id);
        if (p.since) smUrl += '&created_at=gte.' + encodeURIComponent(p.since);
        return fetch(smUrl, { headers: hdrs() })
          .then(function (r) { return r.ok ? r.json() : []; })
          .catch(function () { return []; });
      }

      default:
        return Promise.resolve([]);
    }
  };

  // Sync approved customer_orders → driver `orders` table (so drivers see next-day
  // orders as soon as admin approves, without waiting for packaging dispatch).
  function syncCustomerOrderToDriverOrders(b) {
    var shopId = b.shop_id || b.customer_id;
    var date   = b.delivery_date;
    var items  = b.items;
    var qty    = b.qty;
    var itemIds = b.item_ids || '';
    var note   = b.note || '';
    var coId   = b.id;
    if (!shopId || !date || items === undefined) {
      // Fetch full order row if caller only passed id/status
      if (!coId) return Promise.resolve();
      return fetch(BASE + '/customer_orders?id=eq.' + encodeURIComponent(coId) + '&select=*&limit=1', { headers: hdrs() })
        .then(function(r){ return r.ok ? r.json() : []; })
        .then(function(rows){
          if (!rows || !rows[0]) return;
          var o = rows[0];
          return syncCustomerOrderToDriverOrders({
            id: o.id, shop_id: o.shop_id, shop_name: o.shop_name,
            delivery_date: o.delivery_date, items: o.items, qty: o.qty,
            item_ids: o.item_ids || '', note: o.note || ''
          });
        });
    }
    var dc = 'CO-' + coId;
    // Resolve default driver from shops master — but NEVER overwrite a day-level
    // driver already set on the orders row (substitute / move / shuffle for today).
    return fetch(BASE + '/shops?shop_id=eq.' + encodeURIComponent(shopId) + '&select=assigned_driver,name&limit=1', { headers: hdrs() })
      .then(function(r){ return r.ok ? r.json() : []; })
      .then(function(shops){
        var masterDriver = (shops && shops[0] && shops[0].assigned_driver) || '';
        var shopName = b.shop_name || (shops && shops[0] && shops[0].name) || '';
        function basePayload(driver) {
          return {
            customer_id: shopId, shop_id: shopId,
            shop_name: shopName, driver: driver,
            items: items, qty: qty, item_ids: itemIds, note: note,
            date: date, dc_num: dc
          };
        }
        function keepOrMaster(existingDriver) {
          // Explicit force from caller wins; else keep non-empty day assignment
          if (b.force_driver && b.driver) return String(b.driver);
          var cur = String(existingDriver || '').trim();
          if (cur) return cur;
          if (b.driver) return String(b.driver);
          return masterDriver || '';
        }
        // Upsert by dc_num first, then shop_id+date — always read existing driver
        var findDc = BASE + '/orders?dc_num=eq.' + encodeURIComponent(dc) + '&select=order_id,driver&limit=1';
        return fetch(findDc, { headers: hdrs() })
          .then(function(r){ return r.ok ? r.json() : []; })
          .then(function(rows){
            if (Array.isArray(rows) && rows[0] && rows[0].order_id) {
              return sbPatch('orders', { order_id: rows[0].order_id }, basePayload(keepOrMaster(rows[0].driver)));
            }
            var findShop = BASE + '/orders?shop_id=eq.' + encodeURIComponent(shopId) +
              '&date=eq.' + encodeURIComponent(date) + '&select=order_id,driver&limit=3';
            return fetch(findShop, { headers: hdrs() })
              .then(function(r2){ return r2.ok ? r2.json() : []; })
              .then(function(rows2){
                if (Array.isArray(rows2) && rows2[0] && rows2[0].order_id) {
                  return sbPatch('orders', { order_id: rows2[0].order_id }, basePayload(keepOrMaster(rows2[0].driver)));
                }
                return sbPost('orders', basePayload(keepOrMaster('')));
              });
          });
      });
  }

  function removeDriverOrderForCustomer(b) {
    var coId = b.id;
    var shopId = b.shop_id || b.customer_id;
    var date = b.delivery_date;
    var ops = [];
    if (coId) {
      ops.push(fetch(BASE + '/orders?dc_num=eq.' + encodeURIComponent('CO-' + coId), {
        method: 'DELETE', headers: hdrs()
      }));
    }
    if (shopId && date) {
      ops.push(fetch(BASE + '/orders?shop_id=eq.' + encodeURIComponent(shopId) +
        '&date=eq.' + encodeURIComponent(date) + '&dc_num=like.CO-*', {
        method: 'DELETE', headers: hdrs()
      }));
    }
    return Promise.all(ops).then(function(){ return { ok: true }; });
  }

  // ── POST handler ─────────────────────────────────────────────────────────────
  window.apiPost = function (b) {
    switch (b.action) {

      case 'addShop':
        return sbUpsert('shops', {
          shop_id: b.shop_id, customer_id: b.customer_id || b.shop_id,
          name: b.name, address: b.address || '', area: b.area || '',
           brand: b.brand || null,
          zoho_doc_type: b.zoho_doc_type || 'invoice',
          zoho_contact_id: b.zoho_contact_id || null,
          zoho_person_id: b.zoho_person_id || null,
          zoho_person_id2: b.zoho_person_id2 || null,
          shipping_charge: b.shipping_charge !== undefined && b.shipping_charge !== '' && b.shipping_charge != null
            ? parseFloat(b.shipping_charge) : null,
          payment_terms_days: b.payment_terms_days !== undefined && b.payment_terms_days !== '' && b.payment_terms_days != null
            ? parseInt(b.payment_terms_days, 10) : null,
          assigned_driver: b.assigned_driver || '', mobile: b.mobile || '', email: b.email || '', email2: b.email2 || '', flag: b.flag || '',
          lat: b.lat !== '' && b.lat != null ? parseFloat(b.lat) : null,
          lng: b.lng !== '' && b.lng != null ? parseFloat(b.lng) : null,
          drop_photo_url:        b.drop_photo_url,
              drop_photo_by:         b.drop_photo_by,
              drop_photo_updated_at: b.drop_photo_updated_at,
              drop_photo_file_id:    b.drop_photo_file_id,
          drop_note:              b.drop_note,
              drop_note_by:          b.drop_note_by,
              drop_note_updated_at:  b.drop_note_updated_at,
          last_updated_by: b.last_updated_by || '', last_updated_at: b.last_updated_at || ''
        }, 'shop_id');

      case 'updateShop':
        return sbPatch('shops', { shop_id: b.shop_id }, {
          customer_id: b.customer_id || b.shop_id,
          name: b.name, address: b.address || '', area: b.area || '',
           brand: b.brand !== undefined ? (b.brand || null) : undefined,
          // Only change driver when caller sends assigned_driver — Zoho Pull must not wipe it
          assigned_driver: b.assigned_driver !== undefined ? (b.assigned_driver || '') : undefined,
          mobile: b.mobile !== undefined ? (b.mobile || '') : undefined,
          email: b.email !== undefined ? (b.email || '') : undefined,
          email2: b.email2 !== undefined ? (b.email2 || '') : undefined,
          flag: b.flag !== undefined ? (b.flag || '') : undefined,
          lat: b.lat !== undefined ? (b.lat !== '' && b.lat != null ? parseFloat(b.lat) : null) : undefined,
          lng: b.lng !== undefined ? (b.lng !== '' && b.lng != null ? parseFloat(b.lng) : null) : undefined,
          zoho_doc_type:   b.zoho_doc_type,
          zoho_contact_id: b.zoho_contact_id !== undefined ? (b.zoho_contact_id || null) : undefined,
          zoho_person_id: b.zoho_person_id !== undefined ? (b.zoho_person_id || null) : undefined,
          zoho_person_id2: b.zoho_person_id2 !== undefined ? (b.zoho_person_id2 || null) : undefined,
          shipping_charge: b.shipping_charge !== undefined
            ? (b.shipping_charge === '' || b.shipping_charge == null ? null : parseFloat(b.shipping_charge))
            : undefined,
          payment_terms_days: b.payment_terms_days !== undefined
            ? (b.payment_terms_days === '' || b.payment_terms_days == null ? null : parseInt(b.payment_terms_days, 10))
            : undefined,
          drop_photo_url:        b.drop_photo_url,
              drop_photo_by:         b.drop_photo_by,
              drop_photo_updated_at: b.drop_photo_updated_at,
              drop_photo_file_id:    b.drop_photo_file_id,
          drop_note:              b.drop_note,
              drop_note_by:          b.drop_note_by,
              drop_note_updated_at:  b.drop_note_updated_at,
          last_updated_by: b.last_updated_by || '', last_updated_at: b.last_updated_at || ''
        });

      case 'deleteShop': {
        // Cascade: remove dependent rows first, then the shop.
        // shop_id is the primary key; customer_id is often the same but not always.
        var sid = b.shop_id || b.customer_id;
        var cid = b.customer_id || b.shop_id || sid;
        if (!sid) return Promise.resolve({ ok: false, error: 'Missing shop_id' });

        function delBy(table, col, val) {
          return fetch(BASE + '/' + table + '?' + encodeURIComponent(col) + '=eq.' + encodeURIComponent(val), {
            method: 'DELETE',
            headers: hdrs({ 'Prefer': 'return=minimal' })
          }).then(function (r) {
            if (r.ok) return { ok: true };
            return r.json().then(function (e) {
              return { ok: false, error: e.message || e.hint || e.details || ('Delete failed on ' + table) };
            }).catch(function () { return { ok: false, error: 'Delete failed on ' + table + ' (HTTP ' + r.status + ')' }; });
          }).catch(function () { return { ok: false, error: 'Network error deleting from ' + table }; });
        }

        // Child tables that reference the shop (order matters for FKs)
        var steps = [
          function () { return delBy('customer_notifications', 'shop_id', sid); },
          function () { return delBy('push_subscriptions', 'shop_id', sid); },
          function () { return delBy('customer_orders', 'shop_id', sid); },
          function () { return delBy('deliveries', 'shop_id', sid); },
          function () { return delBy('orders', 'shop_id', sid); }
        ];
        // If customer_id differs, also clear orders keyed by customer_id
        if (cid && cid !== sid) {
          steps.push(function () { return delBy('orders', 'customer_id', cid); });
        }

        return steps.reduce(function (chain, fn) {
          return chain.then(function (prev) {
            if (prev && prev.ok === false) return prev;
            return fn();
          });
        }, Promise.resolve({ ok: true })).then(function (prev) {
          if (prev && prev.ok === false) return prev;
          // Delete the shop row and verify something was removed
          function delShopVerify(col, val) {
            return fetch(BASE + '/shops?' + encodeURIComponent(col) + '=eq.' + encodeURIComponent(val), {
              method: 'DELETE',
              headers: hdrs({ 'Prefer': 'return=representation' })
            }).then(function (r) {
              if (!r.ok) {
                return r.json().then(function (e) {
                  return { ok: false, error: e.message || e.hint || e.details || ('Delete failed (HTTP ' + r.status + ')') };
                }).catch(function () { return { ok: false, error: 'Delete failed (HTTP ' + r.status + ')' }; });
              }
              return r.json().then(function (rows) {
                var n = Array.isArray(rows) ? rows.length : 0;
                if (n > 0) return { ok: true, deleted: n };
                return { ok: false, error: 'No shop found with ' + col + '=' + val + ' (already deleted, or RLS blocked the delete)' };
              }).catch(function () {
                // return=representation may be empty body on some configs
                return { ok: true };
              });
            }).catch(function () { return { ok: false, error: 'Network error deleting shop' }; });
          }
          return delShopVerify('shop_id', sid).then(function (res) {
            if (res.ok) return res;
            if (cid && cid !== sid) return delShopVerify('customer_id', cid);
            return res;
          });
        });
      }

      // Delete a drop-point photo: removes the file from Drive storage first,
      // and only clears the shop's photo fields once that succeeds. If Drive
      // deletion fails, the DB row is left untouched (both still exist) so the
      // photo reference and the actual file never fall out of sync.
      case 'deleteDropPhoto': {
        return sbGet('shops', { shop_id: b.shop_id }, null, 'shop_id,drop_photo_url,drop_photo_file_id')
          .then(function (rows) {
            var row = rows && rows[0];
            if (!row || !row.drop_photo_url) {
              // Nothing to delete — treat as already clean.
              return { ok: true };
            }
            // Prefer the stored file_id (reliable); fall back to parsing the
            // thumbnail URL for older rows saved before file_id was tracked.
            return fetch(CONFIG.DRIVE_UPLOAD_URL, {
              method: 'POST',
              body: JSON.stringify({
                action: 'delete',
                shop_id: b.shop_id,
                file_id: row.drop_photo_file_id || undefined,
                fileUrl: row.drop_photo_url
              })
            })
            .then(function (r) {
              return r.json().catch(function () { return { ok: false, error: 'Bad response from storage service' }; });
            })
            .then(function (delRes) {
              if (!delRes || !delRes.ok) {
                var errMsg = (delRes && delRes.error) || 'Could not delete photo from storage';
                if (window.logError) {
                  window.logError('api.js', 'deleteDropPhoto', new Error('Drive delete failed for shop ' + b.shop_id + ': ' + errMsg));
                }
                return { ok: false, error: errMsg };
              }
              // File confirmed gone from Drive — now safe to clear the DB row.
              return sbPatch('shops', { shop_id: b.shop_id }, {
                drop_photo_url: null,
                drop_photo_by: null,
                drop_photo_updated_at: null,
                drop_photo_file_id: null,
                last_updated_by: b.driver || '',
                last_updated_at: new Date().toLocaleString('en-IN')
              });
            })
            .catch(function (err) {
              if (window.logError) window.logError('api.js', 'deleteDropPhoto', err);
              return { ok: false, error: 'Network error deleting photo' };
            });
          })
          .catch(function (err) {
            if (window.logError) window.logError('api.js', 'deleteDropPhoto', err);
            return { ok: false, error: 'Network error looking up photo' };
          });
      }

      case 'saveGPS':
        return sbPatch('shops', { shop_id: b.shop_id }, {
          lat: parseFloat(b.lat), lng: parseFloat(b.lng),
          last_updated_by: b.driver || '',
          last_updated_at: new Date().toLocaleString('en-IN')
        });

      case 'addOrder':
        return sbPost('orders', {
          customer_id: b.customer_id || b.shop_id, shop_id: b.shop_id || b.customer_id,
          shop_name: b.shop_name, driver: b.driver || 'Logistics',
          items: b.items, qty: b.qty, note: b.note || '', date: b.date,
          dc_num: b.dc_num || ''
        });

      // Batch insert — single request for any number of orders
      case 'addOrders':
        return sbPost('orders', b.orders.map(function (o) {
          return {
            customer_id: o.customer_id || o.shop_id, shop_id: o.shop_id || o.customer_id,
            shop_name: o.shop_name, driver: o.driver || 'Logistics',
            items: o.items, qty: o.qty, item_ids: o.item_ids || '', note: o.note || '', date: o.date,
            dc_num: o.dc_num || ''
          };
        }));

      case 'deleteOrder':
        return sbDelete('orders', { order_id: b.order_id });

      case 'updateOrder':
        return sbPatch('orders', { order_id: b.order_id }, b.patch || {});

      case 'updateOrderDriver':
        // Prefer order_id; fall back to shop_id + date (Tea Post / CO rows sometimes lack clean ids in UI)
        if (b.order_id) {
          return sbPatch('orders', { order_id: b.order_id }, { driver: b.driver });
        }
        if (b.shop_id && b.date) {
          var uShop = BASE + '/orders?date=eq.' + encodeURIComponent(b.date) +
            '&or=(shop_id.eq.' + encodeURIComponent(b.shop_id) + ',customer_id.eq.' + encodeURIComponent(b.shop_id) + ')';
          return fetch(uShop, {
            method: 'PATCH',
            headers: hdrs({ 'Prefer': 'return=minimal' }),
            body: JSON.stringify({ driver: b.driver })
          }).then(function(r) {
            return r.ok ? { ok: true } : r.json().then(function(e) { return { ok: false, error: e.message || 'Error' }; });
          }).catch(function() { return { ok: false, error: 'Network error' }; });
        }
        return Promise.resolve({ ok: false, error: 'order_id or shop_id+date required' });

      case 'substituteDriver':
        // Reassign ALL orders for absent driver on a date → substitute.
        // Why shops were missed before:
        //  - only exact driver match on orders (blank / different driver name skipped)
        //  - Tea Post shops assigned on shops table but order.driver empty or other name
        // Fix: (1) patch by driver+date (2) also move orders whose shop is assigned to `from`
        //       even if order.driver differs (3) report counts
        return (function() {
          var from = String(b.from || '').trim();
          var to = String(b.to || '').trim();
          var date = String(b.date || '').trim();
          if (!from || !to || !date) {
            return Promise.resolve({ ok: false, error: 'from, to, date required' });
          }
          function fetchJson(url) {
            return fetch(url, { headers: hdrs() }).then(function(r){ return r.ok ? r.json() : []; }).catch(function(){ return []; });
          }
          function patchOrderIds(ids, driver) {
            if (!ids.length) return Promise.resolve(0);
            // Patch in chunks of 40 to avoid long URLs / timeouts
            var chunks = [];
            for (var i = 0; i < ids.length; i += 40) chunks.push(ids.slice(i, i + 40));
            return chunks.reduce(function(chain, chunk) {
              return chain.then(function(n) {
                return Promise.all(chunk.map(function(oid) {
                  return sbPatch('orders', { order_id: oid }, { driver: driver }).then(function(res) {
                    return res && res.ok !== false ? 1 : 0;
                  });
                })).then(function(parts) {
                  return n + parts.reduce(function(a, b){ return a + b; }, 0);
                });
              });
            }, Promise.resolve(0));
          }
          // 1) Orders already tagged with from-driver
          var q1 = BASE + '/orders?date=eq.' + encodeURIComponent(date) +
            '&driver=eq.' + encodeURIComponent(from) +
            '&select=order_id,shop_id,customer_id,shop_name,driver';
          // 2) Shops permanently assigned to from-driver
          var qShops = BASE + '/shops?assigned_driver=eq.' + encodeURIComponent(from) +
            '&select=shop_id,customer_id,name,assigned_driver';
          return Promise.all([fetchJson(q1), fetchJson(qShops)]).then(function(pair) {
            var byDriver = Array.isArray(pair[0]) ? pair[0] : [];
            var shops = Array.isArray(pair[1]) ? pair[1] : [];
            var shopIds = {};
            shops.forEach(function(s) {
              if (s.shop_id) shopIds[String(s.shop_id)] = true;
              if (s.customer_id) shopIds[String(s.customer_id)] = true;
            });
            // 3) All orders that day for those shop ids (catches blank/wrong driver on TP rows)
            var idList = Object.keys(shopIds);
            var shopOrderPromises = [];
            for (var i = 0; i < idList.length; i += 30) {
              var slice = idList.slice(i, i + 30);
              var inList = slice.map(function(id){ return encodeURIComponent(id); }).join(',');
              shopOrderPromises.push(fetchJson(
                BASE + '/orders?date=eq.' + encodeURIComponent(date) +
                '&or=(shop_id.in.(' + inList + '),customer_id.in.(' + inList + '))' +
                '&select=order_id,shop_id,customer_id,shop_name,driver'
              ));
            }
            return Promise.all(shopOrderPromises).then(function(chunks) {
              var byShop = [];
              chunks.forEach(function(rows) {
                if (Array.isArray(rows)) byShop = byShop.concat(rows);
              });
              var seen = {};
              var all = [];
              function add(row) {
                if (!row || !row.order_id) return;
                var oid = String(row.order_id);
                if (seen[oid]) return;
                // Only move if currently from-driver OR blank OR shop belongs to from
                var d = String(row.driver || '').trim();
                var sid = String(row.shop_id || row.customer_id || '');
                var shopOwned = sid && shopIds[sid];
                if (d === from || d === '' || shopOwned) {
                  seen[oid] = true;
                  all.push(row);
                }
              }
              byDriver.forEach(add);
              byShop.forEach(add);
              var ids = all.map(function(r){ return r.order_id; });
              return patchOrderIds(ids, to).then(function(moved) {
                return {
                  ok: true,
                  moved: moved,
                  found: ids.length,
                  shops_on_from: shops.length
                };
              });
            });
          });
        })();

      case 'cancelDelivery':
        // Undo a mistaken delivery mark — delete by driver+shop_id+date
        return sbDelete('deliveries', { driver: b.driver, shop_id: b.shop_id, date: b.date });

      // Updates all orders belonging to a customer (used after approving a new customer)
      case 'updateOrderDriverByCustomer':
        return sbPatch('orders', { customer_id: b.customer_id }, { driver: b.driver });

      // Update undelivered orders for one customer from today onwards when their driver changes
      case 'reassignOrdersForCustomer': {
        var today0 = new Date().toISOString().slice(0, 10);
        var sid = encodeURIComponent(b.shop_id);
        var url0 = BASE + '/orders?date=gte.' + encodeURIComponent(today0) +
          '&or=(shop_id.eq.' + sid + ',customer_id.eq.' + sid + ')';
        return fetch(url0, {
          method: 'PATCH',
          headers: hdrs({ 'Prefer': 'return=minimal' }),
          body: JSON.stringify({ driver: b.driver })
        }).then(function(r) {
          return r.ok ? { ok: true } : r.json().then(function(e) { return { ok: false, error: e.message || 'Error' }; });
        }).catch(function() { return { ok: false, error: 'Network error' }; });
      }

      // Bulk: update all undelivered orders belonging to a driver from today onwards
      case 'bulkReassignOrderDriver': {
        var today1 = new Date().toISOString().slice(0, 10);
        var url1 = BASE + '/orders?driver=eq.' + encodeURIComponent(b.from) + '&date=gte.' + encodeURIComponent(today1);
        return fetch(url1, {
          method: 'PATCH',
          headers: hdrs({ 'Prefer': 'return=minimal' }),
          body: JSON.stringify({ driver: b.to })
        }).then(function(r) {
          return r.ok ? { ok: true } : r.json().then(function(e) { return { ok: false, error: e.message || 'Error' }; });
        }).catch(function() { return { ok: false, error: 'Network error' }; });
      }

      case 'markDelivered': {
        var delRow = { driver: b.driver, shop_id: b.shop_id, shop_name: b.shop_name, date: b.date, time: b.time };
        if (b.lat != null) { delRow.lat = b.lat; delRow.lng = b.lng; }
        return sbUpsert('deliveries', delRow, 'driver,shop_id,date');
      }

      case 'saveRouteStart': {
        var rData = { driver: b.driver, date: b.date, start_time: b.startTime };
        if (b.lat != null && b.lng != null) {
          rData.start_lat = parseFloat(b.lat);
          rData.start_lng = parseFloat(b.lng);
        }
        return sbUpsert('routes', rData, 'driver,date');
      }

      case 'saveRoute': {
        var rRow = {
          driver: b.driver, date: b.date,
          shop_order: b.shop_order, total_shops: b.total_shops,
          total_km: b.total_km, est_time: b.est_time
        };
        // Always include start_time when available so it isn't lost on re-upsert
        if (b.start_time) { rRow.start_time = b.start_time; }
        return sbUpsert('routes', rRow, 'driver,date');
      }

      case 'addProduct':
        return sbPost('products', {
          product_id: b.product_id, name: b.name, category: b.category || '',
          price: b.price || '', unit: b.unit || 'Pieces', description: b.description || '',
          tax_id: b.tax_id || null,
          tax_percent: b.tax_percent !== undefined && b.tax_percent !== '' && b.tax_percent != null
            ? parseFloat(b.tax_percent) : null,
          group_id: b.group_id || null, active: b.active !== false
        });

      // Batch insert new products only — ignore duplicates so existing category/price are never overwritten
      case 'addProducts':
        return sbPost('products', b.products.map(function (p) {
          return {
            product_id: p.product_id, name: p.name, category: p.category || '',
            price: p.price || '', unit: p.unit || 'Pieces', description: p.description || '',
            group_id: p.group_id || null, active: p.active !== false
          };
               }), 'resolution=ignore-duplicates,return=minimal');

             // Update prices only for products on NEW orders in current upload
             case 'updateProductPrices': {
               var list = b.products || [];
               if (!list.length) return Promise.resolve({ ok: true, updated: 0 });
               return Promise.all(list.map(function(p){
                 var patch = {};
                 if (p.price !== undefined && p.price !== null && p.price !== '') patch.price = String(p.price);
                 if (p.name) patch.name = p.name;
                 if (!Object.keys(patch).length) return Promise.resolve({ ok: true });
                 return sbPatch('products', { product_id: p.product_id }, patch);
               })).then(function(){ return { ok: true, updated: list.length }; })
                 .catch(function(e){ return { ok: false, error: String(e) }; });
             }

             case 'updateProduct':
        return sbPatch('products', { product_id: b.product_id }, {
          name: b.name, category: b.category || '',
          price: b.price || '', unit: b.unit || 'Pieces', description: b.description || '',
          tax_id: b.tax_id !== undefined ? (b.tax_id || null) : undefined,
          tax_percent: b.tax_percent !== undefined
            ? (b.tax_percent === '' || b.tax_percent == null ? null : parseFloat(b.tax_percent))
            : undefined,
          group_id: b.group_id || null, active: b.active !== false
        });

      case 'deleteProduct':
        return sbDelete('products', { product_id: b.product_id });

      // Product Groups
      case 'addProductGroup':
        return sbPost('product_groups', { name: b.name });

      case 'updateProductGroup':
        return sbPatch('product_groups', { id: b.id }, { name: b.name });

      case 'deleteProductGroup':
        return sbDelete('product_groups', { id: b.id });

      // Bulk assign/remove products to/from a group via junction table
      case 'assignProductsToGroup': {
        var gidInt = parseInt(b.group_id);
        var ops = [];
        if (b.add_ids && b.add_ids.length) {
          // product_id is TEXT in junction table — never parseInt
          var rows = b.add_ids.map(function(pid){ return { product_id: String(pid), group_id: gidInt }; });
          ops.push(fetch(BASE + '/product_group_members', {
            method: 'POST',
            headers: hdrs({ 'Prefer': 'return=minimal,resolution=ignore-duplicates' }),
            body: JSON.stringify(rows)
          }).then(function(r){ return r.ok ? { ok: true } : { ok: false }; })
            .catch(function(){ return { ok: false }; }));
        }
        if (b.remove_ids && b.remove_ids.length) {
          var remStr = b.remove_ids.map(function(pid){ return encodeURIComponent(String(pid)); }).join(',');
          ops.push(fetch(BASE + '/product_group_members?product_id=in.(' + remStr + ')&group_id=eq.' + gidInt, {
            method: 'DELETE',
            headers: hdrs({ 'Prefer': 'return=minimal' })
          }).then(function(r){ return r.ok ? { ok: true } : { ok: false }; })
            .catch(function(){ return { ok: false }; }));
        }
        if (!ops.length) return Promise.resolve({ ok: true });
        return Promise.all(ops)
          .then(function(res){ return res.every(function(r){ return r.ok; }) ? { ok: true } : { ok: false, error: 'Some updates failed' }; })
          .catch(function(){ return { ok: false, error: 'Network error' }; });
      }

      // Get group IDs that a product belongs to (from junction table)
      case 'getProductGroupIds':
        return fetch(BASE + '/product_group_members?product_id=eq.' + encodeURIComponent(String(p.product_id)) + '&select=group_id', {
          headers: hdrs()
        }).then(function(r){ return r.ok ? r.json() : []; })
          .then(function(rows){ return rows.map(function(r){ return r.group_id; }); })
          .catch(function(){ return []; });

      // Customer portal: update shop login credentials + product group
      case 'updateShopLogin': {
        var ids = Array.isArray(b.product_group_ids) ? b.product_group_ids.map(Number).filter(Boolean) : [];
        var patch = {
          product_group_id:  ids.length ? ids[0] : null,
          product_group_ids: ids
        };
        // Only update username/password if explicitly provided — prevents clearing on group-only edits
        if (b.login_username !== undefined) patch.login_username = b.login_username || null;
        if (b.login_password !== undefined) patch.login_password = b.login_password || null;
        return sbPatch('shops', { shop_id: b.shop_id }, patch);
      }

           // Customer: change own password (verified via RPC first)
           case 'changeCustomerPassword':
             return fetch(BASE.replace('/rest/v1','') + '/rest/v1/rpc/change_customer_password', {
               method: 'POST', headers: hdrs(),
               body: JSON.stringify({ p_shop_id: b.shop_id, p_old_password: b.old_password, p_new_password: b.new_password })
             }).then(function(r){ return r.ok ? r.json() : false; })
               .then(function(ok){ return { ok: !!ok }; })
               .catch(function(){ return { ok: false }; });

           // Staff / brand admin: change own password
           // 1) Verify old password via staff_login RPC
           // 2) If valid, patch the password on the staff row (matched by name)
           case 'changeStaffPassword':
             return fetch(BASE.replace('/rest/v1','') + '/rest/v1/rpc/staff_login', {
               method: 'POST', headers: hdrs(),
               body: JSON.stringify({ p_name: b.name, p_password: b.old_password })
             })
             .then(function(r){ return r.ok ? r.json() : []; })
             .then(function(rows){
               var ok = Array.isArray(rows) ? rows.length > 0 : !!rows;
               if (!ok) return { ok: false, error: 'Current password is incorrect' };
               return sbPatch('staff', { name: b.name }, { password: b.new_password });
             })
             .catch(function(){ return { ok: false, error: 'Network error' }; });

           // Customer places order
           // Admin can pass admin_placed / bypass_order_window = true to place
           // even when order window is closed (customers still blocked).
           case 'placeCustomerOrder':
         if (!b.item_ids) console.warn('[api] placeCustomerOrder: item_ids missing');
             var adminPlaced = b.admin_placed === true || b.admin_placed === 'true' ||
               b.bypass_order_window === true || b.bypass_order_window === 'true' ||
               b.placed_by_admin === true || b.placed_by_admin === 'true';
             var afterWindow = function() {
             return _checkShopOrderBlock(b.shop_id).then(function(blk) {
               // Unpaid/manual block still applies to customers; admin override skips shop block too
               if (blk && blk.blocked && !adminPlaced) {
                 return { ok: false, error: blk.reason || 'Ordering blocked for this shop' };
               }
             // Resolve doc type: explicit body → shop master → invoice
             // NOTE: sbGet/filters already adds eq. — pass raw ids, never 'eq.'+id
             var placeDocType = function() {
               if (b.zoho_doc_type) return Promise.resolve(b.zoho_doc_type);
               var sid = b.shop_id;
               return sbGet('shops', { shop_id: sid }).then(function(rows) {
                 var s = Array.isArray(rows) && rows[0] ? rows[0] : null;
                 if (s && s.zoho_doc_type) return s.zoho_doc_type;
                 return sbGet('shops', { customer_id: sid }).then(function(r2) {
                   var s2 = Array.isArray(r2) && r2[0] ? r2[0] : null;
                   return (s2 && s2.zoho_doc_type) || 'invoice';
                 });
               }).catch(function(){ return 'invoice'; });
             };
             return placeDocType().then(function(docType) {
               // Normalize challan aliases so Zoho path never mis-reads
               var dt = String(docType || 'invoice').toLowerCase().trim();
               if (dt === 'deliverychallan' || dt === 'challan' || dt === 'dc' || dt === 'delivery_challans')
                 dt = 'delivery_challan';
               if (dt !== 'delivery_challan' && dt !== 'invoice') dt = 'invoice';
               var st = String(b.status || 'pending').toLowerCase().trim();
               if (st !== 'pending' && st !== 'approved' && st !== 'no_order') st = 'pending';
               var note = b.note || '';
               if (adminPlaced && note && note.indexOf('admin') < 0) {
                 // keep existing note; admin note often already set by UI
               }
               // Customers always order for bakery "tomorrow" in IST.
               // Ignore client delivery_date when not admin (wrong phone date → same-day bug).
               var forcedDate = adminPlaced
                 ? (b.delivery_date || _istTomorrowStr())
                 : _istTomorrowStr();
               var rowBody = {
                 shop_id: b.shop_id, shop_name: b.shop_name,
                 delivery_date: forcedDate,
                 items: b.items, qty: b.qty, item_ids: b.item_ids || '',
                 note: note,
                 status: st,
                 zoho_doc_type: dt
               };
               // Dedupe: same shop + delivery_date → update existing pending/rejected/no_order
               // instead of inserting a second row (fixes hung-UI double-submit from another device).
               // Active pipeline rows (approved/kitchen/packaging/dispatched) block a new place.
               var findUrl = BASE + '/customer_orders?shop_id=eq.' + encodeURIComponent(b.shop_id) +
                 '&delivery_date=eq.' + encodeURIComponent(forcedDate) +
                 '&select=id,status&order=created_at.desc&limit=20';
               return fetch(findUrl, { headers: hdrs() })
                 .then(function(r){ return r.ok ? r.json() : []; })
                 .then(function(rows){
                   var list = Array.isArray(rows) ? rows : [];
                   var reusable = null;
                   var active = null;
                   for (var i = 0; i < list.length; i++) {
                     var es = String(list[i].status || '').toLowerCase();
                     if (es === 'pending' || es === 'rejected' || es === 'no_order') {
                       if (!reusable) reusable = list[i];
                     } else if (es === 'approved' || es === 'kitchen' || es === 'packaging' || es === 'dispatched') {
                       if (!active) active = list[i];
                     }
                   }
                   if (active && !adminPlaced) {
                     return { ok: false, error: 'Order already approved for this date — contact admin to change' };
                   }
                   if (reusable) {
                     var upd = {
                       items: rowBody.items,
                       qty: rowBody.qty,
                       item_ids: rowBody.item_ids,
                       note: rowBody.note,
                       status: 'pending',
                       shop_name: rowBody.shop_name,
                       zoho_doc_type: rowBody.zoho_doc_type,
                       updated_at: new Date().toISOString()
                     };
                     return sbPatch('customer_orders', { id: reusable.id }, upd).then(function(res){
                       if (res && res.ok === false) return res;
                       return { ok: true, id: reusable.id, reused: true, admin_placed: !!adminPlaced };
                     });
                   }
                   // No reusable row — insert new
                   return fetch(BASE + '/customer_orders', {
                     method: 'POST',
                     headers: hdrs({ 'Prefer': 'return=representation' }),
                     body: JSON.stringify(rowBody)
                   }).then(function(r) {
                     if (!r.ok) {
                       return r.json().then(function(e) {
                         return { ok: false, error: (e && (e.message || e.error)) || 'Insert failed' };
                       }).catch(function(){ return { ok: false, error: 'Insert failed' }; });
                     }
                     return r.json().then(function(rows2) {
                       var row = Array.isArray(rows2) ? rows2[0] : rows2;
                       return { ok: true, id: row && row.id, row: row, admin_placed: !!adminPlaced };
                     }).catch(function(){ return { ok: true, admin_placed: !!adminPlaced }; });
                   }).catch(function(){ return { ok: false, error: 'Network error' }; });
                 });
             });
             }); // end _checkShopOrderBlock
             };
             if (adminPlaced) {
               return afterWindow();
             }
             return _checkOrdersOpen().then(function(ow) {
               if (!ow || !ow.open) {
                 return { ok: false, error: (ow && ow.reason) || 'Orders are currently closed.' };
               }
               return afterWindow();
             });

      // Customer marks "no order" for a delivery date (explicit skip)
      case 'markNoOrder': {
        var noShop = b.shop_id;
        // Force IST tomorrow for customers so wrong phone date cannot mark the wrong day
        var noAdmin = b.admin_placed === true || b.admin_placed === 'true' ||
          b.bypass_order_window === true || b.bypass_order_window === 'true';
        var noDate = noAdmin ? (b.delivery_date || _istTomorrowStr()) : _istTomorrowStr();
        var noName = b.shop_name || '';
        if (!noShop || !noDate) return Promise.resolve({ ok: false, error: 'shop_id and delivery_date required' });
        // Prefer update existing row for that shop+date; else insert
        var findUrl = BASE + '/customer_orders?shop_id=eq.' + encodeURIComponent(noShop) +
          '&delivery_date=eq.' + encodeURIComponent(noDate) + '&select=id,status&order=created_at.desc&limit=1';
        return fetch(findUrl, { headers: hdrs() })
          .then(function(r){ return r.ok ? r.json() : []; })
          .then(function(rows){
            var existing = Array.isArray(rows) && rows[0] ? rows[0] : null;
            // Do not overwrite an already-approved / in-pipeline order
            if (existing && ['approved','kitchen','packaging','dispatched'].indexOf((existing.status||'').toLowerCase()) >= 0) {
              return { ok: false, error: 'Order already approved — contact admin to cancel' };
            }
            if (existing) {
              return sbPatch('customer_orders', { id: existing.id }, {
                status: 'no_order', items: '', qty: '', note: b.note || 'No order for this day',
                updated_at: new Date().toISOString()
              });
            }
            return sbPost('customer_orders', {
              shop_id: noShop, shop_name: noName,
              delivery_date: noDate,
              items: '', qty: '', note: b.note || 'No order for this day',
              status: 'no_order',
              zoho_doc_type: 'invoice'
            });
          });
      }

      // Customer cancels "no order" so they can place a real order again
      case 'cancelNoOrder': {
        if (!b.id) return Promise.resolve({ ok: false, error: 'id required' });
        return sbPatch('customer_orders', { id: b.id }, {
          status: 'pending', items: '', qty: '', note: ''
        }).then(function(res){
          // If it was only a no_order marker, delete is cleaner — but patch to pending with empty is fine;
          // customer will replace via place/update. Prefer delete of empty no_order row:
          return fetch(BASE + '/customer_orders?id=eq.' + encodeURIComponent(b.id), {
            method: 'DELETE', headers: hdrs()
          }).then(function(r){
            if (r.ok) return { ok: true };
            return res;
          }).catch(function(){ return res; });
        });
      }

      // Customer editing their own pending order (or amending an approved one)
      case 'updateCustomerOrder': {
        var upd2 = { items: b.items, qty: b.qty, note: b.note || '' };
        if (b.item_ids !== undefined) upd2.item_ids = b.item_ids || '';
        if (b.reset_to_pending) {
          upd2.status = 'pending';
          // Order changed after approve — hold invoice until re-approve
          upd2.payment_status = 'stale';
        }
        // Enforce order window + shop block on customer edits (client can be bypassed).
        // Admin can pass admin_placed / bypass_order_window to edit after close.
        var adminEdit = b.admin_placed === true || b.admin_placed === 'true' ||
          b.bypass_order_window === true || b.bypass_order_window === 'true' ||
          b.placed_by_admin === true || b.placed_by_admin === 'true';
        var doUpdate = function() {
          return sbGet('customer_orders', { id: b.id }).then(function(rows) {
            var o = Array.isArray(rows) && rows[0] ? rows[0] : null;
            var sid = o && o.shop_id ? o.shop_id : b.shop_id;
            return _checkShopOrderBlock(sid).then(function(blk) {
              if (blk && blk.blocked && !adminEdit) {
                return { ok: false, error: blk.reason || 'Ordering blocked for this shop' };
              }
              return sbPatch('customer_orders', { id: b.id }, upd2);
            });
          });
        };
        if (adminEdit) return doUpdate();
        return _checkOrdersOpen().then(function(ow) {
          if (!ow || !ow.open) {
            return { ok: false, error: (ow && ow.reason) || 'Orders are currently closed.' };
          }
          return doUpdate();
        });
      }

      // Admin: mark shop-order delivery sticker printed / not printed
      case 'setOrderStickerPrinted': {
        if (!b.id) return Promise.resolve({ ok: false, error: 'id required' });
        var printed = b.sticker_printed === true || b.sticker_printed === 'true' || b.sticker_printed === 1;
        return sbPatch('customer_orders', { id: b.id }, {
          sticker_printed: printed,
          sticker_printed_at: printed ? new Date().toISOString() : null
        });
      }

      // Admin / kitchen / packaging: update order status
      case 'updateCustomerOrderStatus': {
        var upd = { status: b.status };
        if (b.status === 'approved')   upd.approved_at     = new Date().toISOString();
        if (b.status === 'packaging')  upd.kitchen_done_at = new Date().toISOString();
        if (b.status === 'dispatched') upd.packaged_at     = new Date().toISOString();
        if (b.admin_note !== undefined)      upd.admin_note        = b.admin_note;
        if (b.items !== undefined)           upd.items             = b.items;
        if (b.qty   !== undefined)           upd.qty               = b.qty;
        if (b.item_ids !== undefined)        upd.item_ids          = b.item_ids;
        if (b.note  !== undefined)           upd.note              = b.note;
        if (b.zoho_invoice_id !== undefined) upd.zoho_invoice_id   = b.zoho_invoice_id;
        if (b.zoho_invoice_number !== undefined) upd.zoho_invoice_number = b.zoho_invoice_number;
        if (b.zoho_doc_type !== undefined)   upd.zoho_doc_type     = b.zoho_doc_type;
        // Invoice / payment fields (Phase A)
        if (b.invoice_total !== undefined)   upd.invoice_total    = b.invoice_total;
        if (b.invoice_subtotal !== undefined) upd.invoice_subtotal = b.invoice_subtotal;
        if (b.tax_amount !== undefined)      upd.tax_amount       = b.tax_amount;
        if (b.tax_cgst !== undefined)        upd.tax_cgst         = b.tax_cgst;
        if (b.tax_sgst !== undefined)        upd.tax_sgst         = b.tax_sgst;
        if (b.tax_igst !== undefined)        upd.tax_igst         = b.tax_igst;
        if (b.shipping_amount !== undefined) upd.shipping_amount  = b.shipping_amount;
        if (b.balance_due !== undefined)     upd.balance_due      = b.balance_due;
        if (b.payment_status !== undefined)  upd.payment_status   = b.payment_status;
        if (b.zoho_invoice_status !== undefined) upd.zoho_invoice_status = b.zoho_invoice_status;
        if (b.paid_amount !== undefined)     upd.paid_amount      = b.paid_amount;
        if (b.payment_mode !== undefined)    upd.payment_mode     = b.payment_mode;
        if (b.payment_ref !== undefined)     upd.payment_ref      = b.payment_ref;
        if (b.payment_txn_id !== undefined)  upd.payment_txn_id   = b.payment_txn_id;
        if (b.paid_at !== undefined)         upd.paid_at          = b.paid_at;
        if (b.paid_by !== undefined)         upd.paid_by          = b.paid_by;
        if (b.zoho_payment_id !== undefined) upd.zoho_payment_id  = b.zoho_payment_id;
        if (b.customer_claimed_paid !== undefined) upd.customer_claimed_paid = b.customer_claimed_paid;
        if (b.customer_claimed_at !== undefined)   upd.customer_claimed_at   = b.customer_claimed_at;
        if (b.customer_claim_note !== undefined)   upd.customer_claim_note   = b.customer_claim_note;
        if (b.payment_reminder_sent_at !== undefined) upd.payment_reminder_sent_at = b.payment_reminder_sent_at;
        return sbPatch('customer_orders', { id: b.id }, upd).then(function(res){
          if (!res || !res.ok) return res;
          // When approved (or items updated while approved), sync to driver `orders` table
          // so driver can see next-day orders before packaging/dispatch.
          if (b.status === 'approved' || (b.items !== undefined && b._sync_driver)) {
            return syncCustomerOrderToDriverOrders(b).then(function(){ return res; }).catch(function(){ return res; });
          }
          // Rejected / no_order: remove any early driver row so it does not stay on route
          if (b.status === 'rejected' || b.status === 'no_order') {
            return removeDriverOrderForCustomer(b).then(function(){ return res; }).catch(function(){ return res; });
          }
          return res;
        });
      }

      // Packaging: mark dispatched + create/update the driver orders row in one step
      case 'dispatchCustomerOrder': {
        var now = new Date().toISOString();
        return sbPatch('customer_orders', { id: b.id }, { status: 'dispatched', packaged_at: now })
          .then(function(res) {
            if (!res.ok) return res;
            // Upsert into orders: if CO-{id} already exists (from early approve sync), patch it.
            // Keep existing day-level driver (from substitute/shuffle) — do not restore shops.assigned_driver.
            var dc = 'CO-' + b.id;
            var findOrd = BASE + '/orders?dc_num=eq.' + encodeURIComponent(dc) + '&select=order_id,driver&limit=1';
            return fetch(findOrd, { headers: hdrs() })
              .then(function(r){ return r.ok ? r.json() : []; })
              .then(function(rows){
                function buildPayload(existingDriver) {
                  var cur = String(existingDriver || '').trim();
                  var incoming = String(b.driver || '').trim();
                  // Existing non-empty driver wins (day shuffle); else packaging/shop driver
                  var driver = cur || incoming;
                  return {
                    customer_id: b.shop_id, shop_id: b.shop_id,
                    shop_name:   b.shop_name,
                    driver:      driver,
                    items:       b.items,
                    qty:         b.qty,
                    item_ids:    b.item_ids || '',
                    note:        b.note || '',
                    date:        b.delivery_date,
                    dc_num:      dc
                  };
                }
                if (Array.isArray(rows) && rows[0] && rows[0].order_id) {
                  return sbPatch('orders', { order_id: rows[0].order_id }, buildPayload(rows[0].driver));
                }
                var find2 = BASE + '/orders?shop_id=eq.' + encodeURIComponent(b.shop_id) +
                  '&date=eq.' + encodeURIComponent(b.delivery_date) + '&select=order_id,driver,dc_num&limit=5';
                return fetch(find2, { headers: hdrs() })
                  .then(function(r2){ return r2.ok ? r2.json() : []; })
                  .then(function(rows2){
                    var match = (Array.isArray(rows2) ? rows2 : []).find(function(o){
                      return String(o.dc_num || '').indexOf('CO-') === 0 || !o.dc_num;
                    }) || (rows2 && rows2[0]);
                    if (match && match.order_id) {
                      return sbPatch('orders', { order_id: match.order_id }, buildPayload(match.driver));
                    }
                    return sbPost('orders', buildPayload(''));
                  });
              });
          });
      }

      case 'addDriver':
        return sbPost('drivers', {
          name: b.name, password: b.password, mobile: b.mobile || '',
          color: b.color || 'blue', active: true,
          tracking_url: b.tracking_url || '', tracking_enabled: b.tracking_enabled || false
        });

      case 'updateDriver': {
        var upd = {
          name: b.name, mobile: b.mobile || '', color: b.color, active: b.active,
          tracking_url: b.tracking_url || '', tracking_enabled: b.tracking_enabled || false
        };
        if (b.password) upd.password = b.password;
        return sbPatch('drivers', { id: b.id }, upd);
      }

      case 'deleteDriver':
        return sbDelete('drivers', { id: b.id });

      // Single PATCH — updates all matching rows in one request
      // b.from = source driver (or '' for any), b.to = destination driver
      case 'bulkReassignDriver': {
        var now = new Date().toLocaleString('en-IN');
        var body = { assigned_driver: b.to, last_updated_by: 'Admin (Bulk)', last_updated_at: now };
        var filterStr = b.from
          ? 'assigned_driver=eq.' + encodeURIComponent(b.from)
          : 'assigned_driver=neq.' + encodeURIComponent(b.to);
        return fetch(BASE + '/shops?' + filterStr, {
          method: 'PATCH',
          headers: hdrs({ 'Prefer': 'return=minimal' }),
          body: JSON.stringify(body)
        })
        .then(function (r) { return r.ok ? { ok: true } : { ok: false, error: 'Bulk reassign failed' }; })
        .catch(function () { return { ok: false, error: 'Network error' }; });
      }

      case 'addStaff':
        return sbPost('staff', {
          name: b.name, password: b.password,
          role: b.role || 'admin', brand: b.brand || null, tabs: b.tabs || '[]', active: true
        });

      case 'updateStaff': {
        var upd = { name: b.name, brand: b.brand || null, role: b.role, tabs: b.tabs || '[]', active: b.active };
        if (b.password) upd.password = b.password;
        return sbPatch('staff', { id: b.id }, upd);
      }

      case 'deleteStaff':
        return sbDelete('staff', { id: b.id });

      case 'addNotification':
        return sbPost('notifications', {
          driver_name: b.driver_name, type: b.type, message: b.message, date: b.date || ''
        });

      case 'addNotifications':
        return sbPost('notifications', b.notifications.map(function(n){
          return { driver_name: n.driver_name, type: n.type, message: n.message, date: n.date || '' };
        }));

      case 'markNotificationsRead':
        return fetch(BASE + '/notifications?driver_name=eq.' + encodeURIComponent(b.driver) + '&is_read=eq.false', {
          method: 'PATCH',
          headers: hdrs({ 'Prefer': 'return=minimal' }),
          body: JSON.stringify({ is_read: true })
        })
        .then(function(r){ return r.ok ? { ok: true } : { ok: false }; })
        .catch(function(){ return { ok: false }; });

      case 'clearNotifications':
        var nurl = BASE + '/notifications?driver_name=eq.' + encodeURIComponent(b.driver);
        if (b.only_read) nurl += '&is_read=eq.true';
        return fetch(nurl, {
          method: 'DELETE',
          headers: hdrs({ 'Prefer': 'return=minimal' })
        }).then(function(r){ return r.ok ? { ok: true } : { ok: false }; })
          .catch(function(){ return { ok: false }; });

      case 'cleanOldData': {
        // Delete data older than N days from orders, deliveries, routes, notifications
        var days = (!isNaN(parseInt(b.days)) && parseInt(b.days) >= 0) ? parseInt(b.days) : 7;
        var cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - days + 1);
        var cutoffDate = cutoff.toISOString().slice(0, 10);
        var cutoffTs   = cutoff.toISOString();

        function countHeader(r) {
          var cr = r.headers.get('Content-Range') || '';
          var m  = cr.match(/\*\/(\d+)/);
          return m ? parseInt(m[1]) : 0;
        }

        function delTable(table, filter) {
          return fetch(BASE + '/' + table + '?' + filter, {
            method: 'DELETE',
            headers: hdrs({ 'Prefer': 'count=exact,return=minimal' })
          }).then(function(r){ return r.ok ? countHeader(r) : 0; })
            .catch(function(){ return 0; });
        }

        return Promise.all([
          delTable('orders',                'date=lt.' + encodeURIComponent(cutoffDate)),
          delTable('deliveries',            'date=lt.' + encodeURIComponent(cutoffDate)),
          delTable('routes',                'date=lt.' + encodeURIComponent(cutoffDate)),
          delTable('crate_logs',            'date=lt.' + encodeURIComponent(cutoffDate)),
          delTable('notifications',         'created_at=lt.' + encodeURIComponent(cutoffTs)),
          delTable('customer_notifications','created_at=lt.' + encodeURIComponent(cutoffTs))
        ]).then(function(counts) {
          return {
            ok: true,
            orders:                 counts[0],
            deliveries:             counts[1],
            routes:                 counts[2],
            crate_logs:             counts[3],
            notifications:          counts[4],
            customer_notifications: counts[5],
            cutoff:                 cutoffDate
          };
        }).catch(function(){ return { ok: false, error: 'Network error' }; });
      }

      case 'savePushSubscription': {
        // Multi-device per shop (and admin): only replace the same endpoint.
        // Stores user_agent / device_type so Manage tab can show "2 phone · 1 desktop".
        var sid = String(b.shop_id || '');
        var ua = String(b.user_agent || '').slice(0, 400);
        var dtype = String(b.device_type || '').toLowerCase();
        if (dtype !== 'phone' && dtype !== 'desktop' && dtype !== 'tablet') {
          dtype = _inferDeviceType(ua, b.endpoint);
        }
        var delUrl = BASE + '/push_subscriptions?endpoint=eq.' + encodeURIComponent(b.endpoint || '');
        return fetch(delUrl, {
          method: 'DELETE', headers: hdrs({ 'Prefer': 'return=minimal' })
        }).catch(function(){}).then(function(){
          var row = {
            shop_id:  sid,
            endpoint: b.endpoint,
            p256dh:   b.p256dh,
            auth:     b.auth,
            enabled:  true
          };
          if (ua) row.user_agent = ua;
          if (dtype) row.device_type = dtype;
          return sbPost('push_subscriptions', row).then(function(res){
            // If optional columns missing, retry without them
            if (res && res.ok === false) {
              return sbPost('push_subscriptions', {
                shop_id: sid, endpoint: b.endpoint, p256dh: b.p256dh, auth: b.auth
              });
            }
            return res;
          });
        });
      }

      case 'deletePushSubscription':
        return fetch(BASE + '/push_subscriptions?shop_id=eq.' + encodeURIComponent(b.shop_id), {
          method: 'DELETE', headers: hdrs({ 'Prefer': 'return=minimal' })
        }).then(function(r){ return {ok: r.ok}; }).catch(function(){ return {ok:false}; });

      // Soft-disable one device by endpoint (keep row — do not delete)
      case 'deletePushSubscriptionByEndpoint':
      case 'setPushSubscriptionEnabled': {
        if (!b.endpoint) return Promise.resolve({ ok: false, error: 'endpoint required' });
        var wantOn = true;
        if (b.action === 'deletePushSubscriptionByEndpoint') wantOn = false;
        if (b.enabled === true || b.enabled === 'true' || b.enabled === 1) wantOn = true;
        if (b.enabled === false || b.enabled === 'false' || b.enabled === 0) wantOn = false;
        return fetch(BASE + '/push_subscriptions?endpoint=eq.' + encodeURIComponent(b.endpoint), {
          method: 'PATCH',
          headers: hdrs({ 'Prefer': 'return=representation', 'Content-Type': 'application/json' }),
          body: JSON.stringify({ enabled: wantOn })
        }).then(function(r){
          return r.text().then(function(txt){
            if (!r.ok) {
              if (/enabled|schema cache|column/i.test(txt||'')) {
                return { ok: false, error: 'Missing column. Run SQL:\nALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS enabled boolean DEFAULT true;' };
              }
              return { ok: false, error: txt || ('HTTP ' + r.status) };
            }
            var rows = [];
            try { rows = txt ? JSON.parse(txt) : []; } catch (e) { rows = []; }
            if (Array.isArray(rows) && rows.length === 0) {
              return { ok: false, error: 'No matching device endpoint found' };
            }
            return { ok: true, enabled: wantOn, rows: rows };
          });
        }).catch(function(e){ return { ok: false, error: String(e && e.message || e) }; });
      }

      case 'sendCustomerNotification':
        return sbPost('customer_notifications', {
          shop_id: b.shop_id, shop_name: b.shop_name || '', message: b.message
        }).then(function(res) {
          if (!res.ok) return res;
          return fetch(BASE + '/customer_notifications?shop_id=eq.' + encodeURIComponent(b.shop_id) +
            '&select=id&order=created_at.desc&offset=10', { headers: hdrs() })
            .then(function(r){ return r.ok ? r.json() : []; })
            .then(function(old){
              if (!old.length) return;
              var ids = old.map(function(r){ return r.id; }).join(',');
              return fetch(BASE + '/customer_notifications?id=in.(' + ids + ')', {
                method: 'DELETE', headers: hdrs({ 'Prefer': 'return=minimal' })
              }).catch(function(){});
            }).then(function(){ return res; });
        });

      case 'markCustomerNotifsRead':
        return fetch(BASE + '/customer_notifications?shop_id=eq.' + encodeURIComponent(b.shop_id) + '&is_read=eq.false', {
          method: 'PATCH',
          headers: hdrs({ 'Prefer': 'return=minimal' }),
          body: JSON.stringify({ is_read: true })
        }).then(function(r){ return r.ok ? { ok: true } : { ok: false }; })
          .catch(function(){ return { ok: false }; });

      case 'markCustomerNotifRead': {
        // Mark a single notification as read by id (and shop for safety)
        if (!b.id || !b.shop_id) return Promise.resolve({ ok: false, error: 'missing id' });
        return fetch(BASE + '/customer_notifications?id=eq.' + encodeURIComponent(b.id) +
          '&shop_id=eq.' + encodeURIComponent(b.shop_id), {
          method: 'PATCH',
          headers: hdrs({ 'Prefer': 'return=minimal' }),
          body: JSON.stringify({ is_read: true })
        }).then(function(r){ return r.ok ? { ok: true } : { ok: false }; })
          .catch(function(){ return { ok: false }; });
      }

      case 'clearCustomerNotifs':
        return fetch(BASE + '/customer_notifications?shop_id=eq.' + encodeURIComponent(b.shop_id), {
          method: 'DELETE',
          headers: hdrs({ 'Prefer': 'return=minimal' })
        }).then(function(r){ return r.ok ? { ok: true } : { ok: false }; })
          .catch(function(){ return { ok: false }; });

      case 'setSetting':
        return sbUpsert('settings', {key: b.key, value: b.value}, 'key');

      case 'logCratesTaken':
        return sbUpsert('crate_logs',
          {driver: b.driver, date: b.date, crates_taken: b.crates, taken_time: b.time},
          'driver,date');

      case 'logCratesReturned':
        return sbUpsert('crate_logs',
          {driver: b.driver, date: b.date, crates_returned: b.crates, returned_time: b.time},
          'driver,date');

      // ── 🧂 INGREDIENTS ───────────────────────────────────────────────────────

      case 'saveIngredient': {
        // If id provided → update existing; otherwise → insert new
        // Stock is NOT set here — use addStockMovement / opening adjustment
        var row = {
          name:          b.name,
          unit:          b.unit,
          cost_per_unit: parseFloat(b.cost_per_unit) || 0
        };
        if (b.reorder_level !== undefined && b.reorder_level !== null && b.reorder_level !== '') {
          row.reorder_level = parseFloat(b.reorder_level);
          if (isNaN(row.reorder_level)) row.reorder_level = null;
        }
        if (b.reorder_qty !== undefined && b.reorder_qty !== null && b.reorder_qty !== '') {
          row.reorder_qty = parseFloat(b.reorder_qty);
          if (isNaN(row.reorder_qty)) row.reorder_qty = null;
        }
        if (b.supplier_note !== undefined) row.supplier_note = b.supplier_note || null;
        if (b.id) {
          return sbPatch('ingredients', { id: b.id }, row);
        }
        return sbPost('ingredients', row, 'return=representation')
          .then(function(r){ return r.ok ? { ok: true } : r; });
      }

      case 'deleteIngredient':
        // Cascades to product_recipes via FK ON DELETE CASCADE
        // Block if stock movements exist (RESTRICT on stock_movements.ingredient_id)
        return sbDelete('ingredients', { id: b.id });

      // ── 📋 RECIPES ───────────────────────────────────────────────────────────

      case 'saveRecipe': {
        // Strategy: delete all existing lines for this product, then re-insert.
        // Simpler than diffing — recipes are small and saved atomically.
        var pid = b.product_id;
        var lines = Array.isArray(b.lines) ? b.lines.filter(function(l){
          return l.ingredient_id && l.qty_per_unit > 0;
        }) : [];

        // Step 1: delete existing lines for this product
        return fetch(BASE + '/product_recipes?product_id=eq.' + encodeURIComponent(pid), {
          method: 'DELETE',
          headers: hdrs({ 'Prefer': 'return=minimal' })
        })
        .then(function(r){
          if (!r.ok) return { ok: false, error: 'Failed to clear old recipe lines' };
          // Step 2: insert new lines (skip if empty — just clearing is valid)
          if (!lines.length) return { ok: true };
          var rows = lines.map(function(l){
            return {
              product_id:      String(pid),
              ingredient_id:   parseInt(l.ingredient_id),
              ingredient_name: l.ingredient_name || '',
              qty_per_unit:    parseFloat(l.qty_per_unit),
              unit:            l.unit || ''
            };
          });
          return sbPost('product_recipes', rows);
        })
        .catch(function(){ return { ok: false, error: 'Network error' }; });
      }

      // ── 📦 INVENTORY — stock movements (raw materials) ───────────────────────
      // qty is signed: + in (purchase/return/adjustment up), - out (consume/wastage/adjustment down)
      // Block negative stock unless force=true

      case 'addStockMovement': {
        var iid = parseInt(b.ingredient_id, 10);
        var mType = String(b.movement_type || '').trim();
        var qtyRaw = parseFloat(b.qty);
        var allowNeg = !!b.force;
        var validTypes = { purchase:1, production_consume:1, adjustment:1, wastage:1, return:1 };
        if (!iid || isNaN(iid)) return Promise.resolve({ ok: false, error: 'ingredient_id required' });
        if (!validTypes[mType]) return Promise.resolve({ ok: false, error: 'invalid movement_type' });
        if (!qtyRaw || isNaN(qtyRaw) || qtyRaw === 0) return Promise.resolve({ ok: false, error: 'qty must be non-zero' });

        // Normalize sign by type (UI may send absolute qty for consume/wastage)
        var signedQty = qtyRaw;
        if (mType === 'purchase' || mType === 'return') {
          signedQty = Math.abs(qtyRaw);
        } else if (mType === 'production_consume' || mType === 'wastage') {
          signedQty = -Math.abs(qtyRaw);
        }
        // adjustment: keep sign as provided

        return fetch(BASE + '/ingredients?id=eq.' + iid + '&select=id,name,unit,current_stock&limit=1', { headers: hdrs() })
          .then(function (r) { return r.ok ? r.json() : []; })
          .then(function (rows) {
            var ing = rows && rows[0];
            if (!ing) return { ok: false, error: 'Ingredient not found' };
            var cur = parseFloat(ing.current_stock);
            if (isNaN(cur)) cur = 0;
            var next = cur + signedQty;
            if (next < -0.000001 && !allowNeg) {
              return {
                ok: false,
                error: 'Insufficient stock for ' + (ing.name || iid) +
                  ' (have ' + cur + ' ' + (ing.unit || '') + ', need ' + Math.abs(signedQty) + ')',
                current_stock: cur,
                needed: Math.abs(signedQty)
              };
            }
            var move = {
              ingredient_id: iid,
              ingredient_name: ing.name || '',
              movement_type: mType,
              qty: signedQty,
              unit: ing.unit || b.unit || '',
              balance_after: next,
              ref_type: b.ref_type || 'manual',
              ref_id: b.ref_id != null ? String(b.ref_id) : null,
              note: b.note || null,
              created_by: b.created_by || null
            };
            return fetch(BASE + '/stock_movements', {
              method: 'POST',
              headers: hdrs({ 'Prefer': 'return=representation' }),
              body: JSON.stringify(move)
            }).then(function (r) {
              if (!r.ok) {
                return r.json().then(function (e) {
                  return { ok: false, error: (e && e.message) || 'Failed to insert movement' };
                }).catch(function () { return { ok: false, error: 'Failed to insert movement' }; });
              }
              return sbPatch('ingredients', { id: iid }, { current_stock: next }).then(function (pr) {
                if (!pr || !pr.ok) {
                  return { ok: false, error: 'Movement saved but stock update failed — check ledger' };
                }
                return { ok: true, current_stock: next, qty: signedQty, ingredient_id: iid };
              });
            });
          })
          .catch(function () { return { ok: false, error: 'Network error' }; });
      }

      case 'applyProductionConsumption': {
        // lines: [{ ingredient_id, qty }] — qty = amount to consume (positive)
        // ref_id should be production date YYYY-MM-DD
        var consLines = Array.isArray(b.lines) ? b.lines : [];
        var prodDate = b.ref_id || b.date || '';
        var forceAll = !!b.force;
        var createdBy = b.created_by || null;
        if (!consLines.length) return Promise.resolve({ ok: false, error: 'No consumption lines' });

        function consumeOne(idx, results) {
          if (idx >= consLines.length) {
            var failed = results.filter(function (x) { return !x.ok; });
            return {
              ok: failed.length === 0,
              results: results,
              error: failed.length ? (failed[0].error || 'Some lines failed') : null
            };
          }
          var line = consLines[idx];
          var body = {
            action: 'addStockMovement',
            ingredient_id: line.ingredient_id,
            movement_type: 'production_consume',
            qty: Math.abs(parseFloat(line.qty) || 0),
            ref_type: 'production_date',
            ref_id: prodDate,
            note: b.note || ('Production ' + prodDate),
            created_by: createdBy,
            force: forceAll
          };
          // Re-enter same switch via internal call pattern — inline the logic by recursive apiPost not available;
          // call the movement path by simulating: we inline fetch sequence
          return window.apiPost(body).then(function (r) {
            results.push(Object.assign({ ingredient_id: line.ingredient_id }, r || { ok: false }));
            if (r && !r.ok && !forceAll) {
              // stop on first failure when not forcing
              return {
                ok: false,
                results: results,
                error: r.error || 'Stopped on insufficient stock'
              };
            }
            return consumeOne(idx + 1, results);
          });
        }
        return consumeOne(0, []);
      }

      case 'updateIngredientStockSettings': {
        // reorder only — never current_stock
        if (!b.id) return Promise.resolve({ ok: false, error: 'id required' });
        var patch = {};
        if (b.reorder_level !== undefined) {
          var rl = b.reorder_level === null || b.reorder_level === '' ? null : parseFloat(b.reorder_level);
          patch.reorder_level = (rl !== null && isNaN(rl)) ? null : rl;
        }
        if (b.reorder_qty !== undefined) {
          var rq = b.reorder_qty === null || b.reorder_qty === '' ? null : parseFloat(b.reorder_qty);
          patch.reorder_qty = (rq !== null && isNaN(rq)) ? null : rq;
        }
        if (b.supplier_note !== undefined) patch.supplier_note = b.supplier_note || null;
        if (!Object.keys(patch).length) return Promise.resolve({ ok: false, error: 'nothing to update' });
        return sbPatch('ingredients', { id: b.id }, patch);
      }

      // ── Invoice payment (Phase A) ─────────────────────────────────────────────

      // Confirm weekly pay request: mark all claimed unpaid invoices for shop as paid
      case 'confirmShopPaymentRequest': {
        var shopId = b.shop_id != null ? String(b.shop_id) : '';
        var ids = Array.isArray(b.ids) ? b.ids.map(String) : [];
        if (!shopId && !ids.length) return Promise.resolve({ ok: false, error: 'shop_id or ids required' });
        var mode = b.payment_mode || 'bank';
        var ref = b.payment_ref || '';
        var txnId = b.payment_txn_id != null ? String(b.payment_txn_id).trim().slice(0, 64) : '';
        var paidBy = b.paid_by || 'admin';
        var paidAt = b.paid_at || new Date().toISOString();
        // Fetch open claimed rows for shop
        var q = BASE + '/customer_orders?select=id,shop_id,balance_due,invoice_total,payment_status,customer_claimed_paid,zoho_invoice_number';
        if (ids.length) {
          q += '&id=in.(' + ids.join(',') + ')';
        } else {
          q += '&shop_id=eq.' + encodeURIComponent(shopId) + '&customer_claimed_paid=eq.true';
        }
        return fetch(q, { headers: hdrs() })
          .then(function(r){ return r.ok ? r.json() : []; })
          .then(function(rows){
            if (!Array.isArray(rows)) rows = [];
            // Also include explicitly requested ids even if claim flag missing
            var targets = rows.filter(function(o){
              var st = String(o.payment_status||'').toLowerCase();
              if (st === 'paid') return false;
              if (ids.length) return ids.indexOf(String(o.id)) >= 0;
              return !!o.customer_claimed_paid;
            });
            if (!targets.length && ids.length) {
              // Fallback patch each id
              targets = ids.map(function(id){ return { id: id }; });
            }
            if (!targets.length) return { ok: true, updated: 0, message: 'No open requests' };
            var chain = Promise.resolve();
            var updated = 0;
            targets.forEach(function(o){
              chain = chain.then(function(){
                var due = o.balance_due != null ? parseFloat(o.balance_due) : parseFloat(o.invoice_total);
                if (isNaN(due)) due = 0;
                var body = {
                  payment_status: 'paid',
                  balance_due: 0,
                  paid_amount: due,
                  payment_mode: mode,
                  payment_ref: ref,
                  paid_by: paidBy,
                  paid_at: paidAt,
                  customer_claimed_paid: false
                };
                if (txnId) body.payment_txn_id = txnId;
                return sbPatch('customer_orders', { id: o.id }, body).then(function(){ updated++; });
              });
            });
            return chain.then(function(){ return { ok: true, updated: updated }; });
          })
          .catch(function(e){ return { ok: false, error: String(e && e.message || e) }; });
      }

      case 'markInvoicePayment': {
        // Admin verifies payment received — or undoes paid → unpaid
        var st = (b.payment_status || 'paid').toLowerCase();
        var payUpd = {
          payment_status: st,
          balance_due: b.balance_due != null ? b.balance_due : (st === 'paid' ? 0 : null),
          paid_amount: b.paid_amount != null ? b.paid_amount : null,
          payment_mode: b.payment_mode != null ? b.payment_mode : '',
          payment_ref: b.payment_ref != null ? b.payment_ref : '',
          paid_by: b.paid_by != null ? b.paid_by : '',
          customer_claimed_paid: false
        };
        if (b.payment_txn_id !== undefined) {
          payUpd.payment_txn_id = b.payment_txn_id != null ? String(b.payment_txn_id).trim().slice(0, 64) : null;
        }
        if (st === 'paid') {
          payUpd.paid_at = b.paid_at || new Date().toISOString();
          if (payUpd.balance_due == null) payUpd.balance_due = 0;
        } else {
          // Undo paid: clear paid markers
          payUpd.paid_at = null;
          payUpd.paid_amount = null;
          payUpd.payment_mode = '';
          payUpd.payment_ref = '';
          payUpd.payment_txn_id = null;
          payUpd.paid_by = '';
          if (b.balance_due != null) payUpd.balance_due = b.balance_due;
        }
        if (b.invoice_total !== undefined) payUpd.invoice_total = b.invoice_total;
        if (b.zoho_payment_id !== undefined) payUpd.zoho_payment_id = b.zoho_payment_id;
        return sbPatch('customer_orders', { id: b.id }, payUpd).then(function(res) {
          if (!res || res.ok === false) return res;
          // Close any pending payment_requests that include this order id
          if (st === 'paid') {
            var oid = Number(b.id);
            return fetch(
              BASE + '/payment_requests?status=eq.pending&order_ids=cs.{' + oid + '}',
              {
                method: 'PATCH',
                headers: hdrs({ Prefer: 'return=minimal' }),
                body: JSON.stringify({
                  status: 'approved',
                  action: 'approve',
                  action_at: new Date().toISOString(),
                  action_by: b.paid_by || '',
                  action_note: b.payment_ref || null,
                  updated_at: new Date().toISOString()
                })
              }
            )
              .then(function() { return res; })
              .catch(function() { return res; });
          }
          return res;
        });
      }

      // List payment request log (pending / approved / rejected)
      // Optional b.select for light polls (e.g. id,shop_name,status,requested_at)
      case 'getPaymentRequests': {
        var prSel = (b.select && String(b.select).trim()) ? String(b.select).trim() : '*';
        var prUrl = BASE + '/payment_requests?select=' + encodeURIComponent(prSel) +
          '&order=requested_at.desc&limit=' + encodeURIComponent(String(b.limit || 100));
        if (b.status) prUrl += '&status=eq.' + encodeURIComponent(String(b.status));
        if (b.shop_id) prUrl += '&shop_id=eq.' + encodeURIComponent(String(b.shop_id));
        return fetch(prUrl, { headers: hdrs() })
          .then(function(r) { return r.ok ? r.json() : []; })
          .catch(function() { return []; });
      }

      // Zoho inbound/outbound audit log (Payments → Zoho tracking tab)
      case 'getZohoTracking': {
        var ztSel = 'id,direction,category,status,order_id,shop_id,shop_name,zoho_doc_id,zoho_doc_number,zoho_payment_id,reference_number,amount,source,message,error_message,request_summary,response_summary,created_at,finished_at';
        var ztLimit = Math.min(200, Math.max(1, Number(b.limit) || 50));
        var ztOffset = Math.max(0, Number(b.offset) || 0);
        var ztUrl = BASE + '/zoho_tracking?select=' + encodeURIComponent(ztSel) +
          '&order=created_at.desc&limit=' + encodeURIComponent(String(ztLimit)) +
          '&offset=' + encodeURIComponent(String(ztOffset));
        if (b.direction) ztUrl += '&direction=eq.' + encodeURIComponent(String(b.direction));
        if (b.category) ztUrl += '&category=eq.' + encodeURIComponent(String(b.category));
        if (b.status) ztUrl += '&status=eq.' + encodeURIComponent(String(b.status));
        if (b.shop_id) ztUrl += '&shop_id=eq.' + encodeURIComponent(String(b.shop_id));
        if (b.today_only) {
          var now = new Date();
          var istOffsetMs = 5.5 * 60 * 60 * 1000;
          var ist = new Date(now.getTime() + istOffsetMs);
          var y = ist.getUTCFullYear();
          var m = String(ist.getUTCMonth() + 1).padStart(2, '0');
          var d = String(ist.getUTCDate()).padStart(2, '0');
          var dayStartUtc = new Date(Date.UTC(y, Number(m) - 1, Number(d), 0, 0, 0) - istOffsetMs);
          ztUrl += '&created_at=gte.' + encodeURIComponent(dayStartUtc.toISOString());
        }
        return fetch(ztUrl, { headers: hdrs({ Prefer: 'count=exact' }) })
          .then(function(r) {
            var range = r.headers.get('content-range') || r.headers.get('Content-Range') || '';
            var total = 0;
            var mm = String(range).match(/\/(\d+)/);
            if (mm) total = Number(mm[1]);
            if (!r.ok) return { rows: [], total: 0 };
            return r.json().then(function(rows) {
              rows = Array.isArray(rows) ? rows : [];
              return { rows: rows, total: total || (ztOffset + rows.length) };
            });
          })
          .catch(function() { return { rows: [], total: 0 }; });
      }

      case 'deleteZohoTracking': {
        var delUrl = BASE + '/zoho_tracking?';
        if (b.id != null && b.id !== '') {
          delUrl += 'id=eq.' + encodeURIComponent(String(b.id));
        } else if (Array.isArray(b.ids) && b.ids.length) {
          delUrl += 'id=in.(' + b.ids.map(function(id){ return encodeURIComponent(String(id)); }).join(',') + ')';
        } else {
          var parts = [];
          if (b.direction) parts.push('direction=eq.' + encodeURIComponent(String(b.direction)));
          if (b.category) parts.push('category=eq.' + encodeURIComponent(String(b.category)));
          if (b.status) parts.push('status=eq.' + encodeURIComponent(String(b.status)));
          if (b.today_only) {
            var now2 = new Date();
            var off2 = 5.5 * 60 * 60 * 1000;
            var ist2 = new Date(now2.getTime() + off2);
            var y2 = ist2.getUTCFullYear();
            var m2 = String(ist2.getUTCMonth() + 1).padStart(2, '0');
            var d2 = String(ist2.getUTCDate()).padStart(2, '0');
            var start2 = new Date(Date.UTC(y2, Number(m2) - 1, Number(d2), 0, 0, 0) - off2);
            parts.push('created_at=gte.' + encodeURIComponent(start2.toISOString()));
          }
          if (!parts.length && !b.delete_all) return Promise.resolve({ ok: false, error: 'Refusing to delete all rows without delete_all' });
          delUrl += parts.join('&') || 'id=gt.0';
        }
        return fetch(delUrl, { method: 'DELETE', headers: hdrs({ Prefer: 'return=representation' }) })
          .then(function(r) {
            if (!r.ok) return r.text().then(function(t){ return { ok: false, error: t || ('HTTP ' + r.status) }; });
            return r.json().then(function(rows){ return { ok: true, deleted: Array.isArray(rows) ? rows.length : 0 }; }).catch(function(){ return { ok: true }; });
          })
          .catch(function(e){ return { ok: false, error: String(e && e.message || e) }; });
      }

      // Admin approve / reject a payment_requests row (and sync order flags)
      case 'resolvePaymentRequest': {
        var prId = b.id != null ? b.id : b.request_id;
        var act = String(b.action || '').toLowerCase(); // approve | reject
        if (!prId) return Promise.resolve({ ok: false, error: 'Missing request id' });
        if (act !== 'approve' && act !== 'reject') {
          return Promise.resolve({ ok: false, error: 'action must be approve or reject' });
        }
        var newStatus = act === 'approve' ? 'approved' : 'rejected';
        var prPatch = {
          status: newStatus,
          action: act,
          action_at: new Date().toISOString(),
          action_by: b.action_by || b.paid_by || '',
          action_note: b.action_note || b.note || null,
          updated_at: new Date().toISOString()
        };
        return fetch(BASE + '/payment_requests?id=eq.' + encodeURIComponent(prId), {
          method: 'PATCH',
          headers: hdrs({ Prefer: 'return=representation' }),
          body: JSON.stringify(prPatch)
        }).then(function(r) {
          return r.json().then(function(rows) {
            if (!r.ok) {
              return { ok: false, error: (rows && rows.message) || 'Update failed' };
            }
            var row = Array.isArray(rows) ? rows[0] : rows;
            var orderIds = (row && row.order_ids) ? row.order_ids : (b.order_ids || []);
            if (!Array.isArray(orderIds)) orderIds = [];
            // Clear claim flags on related orders; if approve, mark paid handled by caller or here
            var tasks = orderIds.map(function(oid) {
              if (act === 'reject') {
                return sbPatch('customer_orders', { id: oid }, {
                  customer_claimed_paid: false,
                  customer_claimed_at: null
                });
              }
              // approve: leave markInvoicePayment to UI (needs amounts); just clear claim if already paid path
              return sbPatch('customer_orders', { id: oid }, { customer_claimed_paid: false });
            });
            return Promise.all(tasks).then(function() {
              return { ok: true, request: row, status: newStatus };
            });
          });
        }).catch(function(e) {
          return { ok: false, error: String(e && e.message || e) };
        });
      }

      // Latest open PayU attempt for a shop / user (status=started|pending)
      case 'getOpenPaymentAttempt': {
        var gaUrl = BASE + '/payment_attempts?select=id,txnid,status,amount,shop_id,login_username,error_message,started_at,completed_at' +
          '&status=in.(started,pending)&order=started_at.desc&limit=1';
        if (b.txnid) gaUrl += '&txnid=eq.' + encodeURIComponent(String(b.txnid));
        else if (b.shop_id) gaUrl += '&shop_id=eq.' + encodeURIComponent(String(b.shop_id));
        else if (b.login_username) gaUrl += '&login_username=eq.' + encodeURIComponent(String(b.login_username).toLowerCase());
        else return Promise.resolve(null);
        return fetch(gaUrl, { headers: hdrs() })
          .then(function(r) { return r.ok ? r.json() : []; })
          .then(function(rows) { return (Array.isArray(rows) && rows[0]) ? rows[0] : null; })
          .catch(function() { return null; });
      }

      // Mark a started PayU attempt abandoned (customer / brand cancel)
      // Prefer edge payu-cancel-payment (service role). This is a REST fallback.
      case 'cancelPaymentAttempt': {
        var cTxn = b.txnid != null ? String(b.txnid).trim() : '';
        var cShop = b.shop_id != null ? String(b.shop_id).trim() : '';
        var cUser = b.login_username != null ? String(b.login_username).trim().toLowerCase() : '';
        var cReason = (b.reason != null ? String(b.reason) : 'Cancelled by user').slice(0, 200);
        if (!cTxn && !cShop && !cUser) {
          return Promise.resolve({ ok: false, error: 'Provide txnid, shop_id, or login_username' });
        }
        var findUrl = BASE + '/payment_attempts?select=id,txnid,status,shop_id&status=in.(started,pending)&order=started_at.desc&limit=1';
        if (cTxn) findUrl = BASE + '/payment_attempts?select=id,txnid,status,shop_id&txnid=eq.' + encodeURIComponent(cTxn) + '&limit=1';
        else if (cShop) findUrl += '&shop_id=eq.' + encodeURIComponent(cShop);
        else findUrl += '&login_username=eq.' + encodeURIComponent(cUser);
        return fetch(findUrl, { headers: hdrs() }).then(function(r) {
          return r.json().then(function(rows) {
            if (!r.ok) return { ok: false, error: (rows && rows.message) || 'Lookup failed' };
            var row = Array.isArray(rows) ? rows[0] : null;
            if (!row) return { ok: true, cancelled: false, message: 'No open payment attempt found' };
            var st = String(row.status || '').toLowerCase();
            if (st === 'success') return { ok: false, error: 'Payment already succeeded — cannot cancel', txnid: row.txnid };
            if (st !== 'started' && st !== 'pending') {
              return { ok: true, cancelled: false, message: 'Attempt already closed (' + st + ')', txnid: row.txnid, status: st };
            }
            var nowIso = new Date().toISOString();
            return fetch(BASE + '/payment_attempts?id=eq.' + encodeURIComponent(row.id), {
              method: 'PATCH',
              headers: hdrs({ Prefer: 'return=representation' }),
              body: JSON.stringify({
                status: 'abandoned',
                error_message: cReason,
                completed_at: nowIso,
                updated_at: nowIso
              })
            }).then(function(ur) {
              return ur.json().then(function(uRows) {
                if (!ur.ok) return { ok: false, error: (uRows && uRows.message) || 'Update failed' };
                return { ok: true, cancelled: true, txnid: row.txnid, status: 'abandoned' };
              });
            });
          });
        }).catch(function(e) {
          return { ok: false, error: String(e && e.message || e) };
        });
      }

      // Delete draft invoice / challan from app only (does NOT delete in Zoho)
      case 'deleteCustomerOrder': {
        var delId = b.id != null ? b.id : b.order_id;
        if (delId == null || delId === '') {
          return Promise.resolve({ ok: false, error: 'Missing order id' });
        }
        return fetch(BASE + '/customer_orders?id=eq.' + encodeURIComponent(delId) + '&select=id,payment_status,zoho_invoice_number,shop_id,delivery_date&limit=1', {
          headers: hdrs()
        }).then(function (r) {
          return r.json().then(function (rows) {
            if (!r.ok) return { ok: false, error: (rows && rows.message) || 'Lookup failed' };
            var row = Array.isArray(rows) ? rows[0] : rows;
            if (!row) return { ok: false, error: 'Order not found (already deleted?)' };
            var pst = String(row.payment_status || '').toLowerCase();
            if (pst === 'paid' && !b.force) {
              return { ok: false, error: 'Cannot delete a paid invoice. Undo paid first.' };
            }
            // Remove matching driver `orders` row if synced as CO-{id}
            var coKey = 'CO-' + String(delId);
            return sbDelete('orders', { order_id: coKey }).catch(function () {
              return { ok: true };
            }).then(function () {
              return fetch(BASE + '/orders?dc_num=eq.' + encodeURIComponent(coKey), {
                method: 'DELETE',
                headers: hdrs()
              }).catch(function () { return null; });
            }).then(function () {
              return sbDelete('customer_orders', { id: delId });
            }).then(function (delRes) {
              if (delRes && delRes.ok === false) return delRes;
              return {
                ok: true,
                deleted_id: delId,
                zoho_invoice_number: row.zoho_invoice_number || '',
                note: 'Deleted from app only — Zoho document was not changed'
              };
            });
          });
        }).catch(function (e) {
          return { ok: false, error: String(e && e.message || e) };
        });
      }

      // Customer weekly payment request for one or more invoice orders
      case 'customerRequestPayment': {
        var ids = Array.isArray(b.ids) ? b.ids : (b.id != null ? [b.id] : []);
        var note = b.note || b.customer_claim_note || '';
        var shopId = b.shop_id != null ? String(b.shop_id) : '';
        var shopName = b.shop_name != null ? String(b.shop_name) : '';
        if (!ids.length) return Promise.resolve({ ok: false, error: 'No invoice ids' });
        var claimedAt = new Date().toISOString();
        var reqPatch = {
          customer_claimed_paid: true,
          customer_claimed_at: claimedAt,
          customer_claim_note: note
        };
        if (b.payment_ref) reqPatch.payment_ref = String(b.payment_ref).trim().slice(0, 64);
        if (b.payment_proof_url) reqPatch.payment_proof_url = String(b.payment_proof_url).trim();
        if (b.payment_proof_file_id) reqPatch.payment_proof_file_id = String(b.payment_proof_file_id).trim();
        var numericIds = ids.map(function(id) { return Number(id); }).filter(function(n) { return !isNaN(n); });
        return Promise.all(ids.map(function(id) {
          return sbPatch('customer_orders', { id: id }, reqPatch);
        })).then(function(results) {
          var fail = (results || []).filter(function(r) { return !r || r.ok === false; });
          if (fail.length === results.length) {
            return {
              ok: false,
              error: (fail[0] && fail[0].error) || 'Failed to save claim on invoices',
              failed: fail.length
            };
          }
          // Load invoice numbers / amount for log row
          var idList = numericIds.join(',');
          var invQ = BASE + '/customer_orders?id=in.(' + idList + ')&select=id,zoho_invoice_number,balance_due,invoice_total,shop_id,shop_name';
          return fetch(invQ, { headers: hdrs() }).then(function(r) {
            return r.ok ? r.json() : [];
          }).catch(function() { return []; }).then(function(rows) {
            rows = Array.isArray(rows) ? rows : [];
            var amount = 0;
            var invNums = [];
            rows.forEach(function(row) {
              var due = parseFloat(row.balance_due != null ? row.balance_due : row.invoice_total) || 0;
              amount += due;
              if (row.zoho_invoice_number) invNums.push(String(row.zoho_invoice_number));
              if (!shopId && row.shop_id) shopId = String(row.shop_id);
              if (!shopName && row.shop_name) shopName = String(row.shop_name);
            });
            if (b.amount != null && !isNaN(Number(b.amount))) amount = Number(b.amount);
            var logRow = {
              shop_id: shopId || null,
              shop_name: shopName || null,
              order_ids: numericIds,
              amount: amount,
              invoice_numbers: invNums.join(', '),
              status: 'pending',
              customer_note: note || null,
              payment_ref: b.payment_ref ? String(b.payment_ref).trim().slice(0, 64) : null,
              payment_proof_file_id: b.payment_proof_file_id ? String(b.payment_proof_file_id).trim() : null,
              payment_proof_url: b.payment_proof_url ? String(b.payment_proof_url).trim() : null,
              requested_at: claimedAt,
              requested_by: b.requested_by || 'customer'
            };
            return sbPost('payment_requests', logRow).then(function(ins) {
              if (ins && ins.ok === false) {
                // Claims saved; log insert failed — still ok for customer, admin has order flags
                console.warn('[customerRequestPayment] payment_requests insert failed', ins.error);
                return { ok: true, count: ids.length, shop_id: shopId, log_ok: false, error_log: ins.error };
              }
              return { ok: true, count: ids.length, shop_id: shopId, log_ok: true };
            }).catch(function(e) {
              console.warn('[customerRequestPayment] payment_requests insert error', e);
              return { ok: true, count: ids.length, shop_id: shopId, log_ok: false };
            });
          });
        });
      }

      case 'customerClaimPaid': {
        // Single-invoice claim — also write payment_requests log
        var claimId = b.id;
        var claimNote = b.note || b.customer_claim_note || '';
        var claimPatch2 = {
          customer_claimed_paid: true,
          customer_claimed_at: new Date().toISOString(),
          customer_claim_note: claimNote
        };
        if (b.payment_ref) claimPatch2.payment_ref = String(b.payment_ref).trim().slice(0, 64);
        if (b.payment_proof_url) claimPatch2.payment_proof_url = String(b.payment_proof_url).trim();
        if (b.payment_proof_file_id) claimPatch2.payment_proof_file_id = String(b.payment_proof_file_id).trim();
        return sbPatch('customer_orders', { id: claimId }, claimPatch2).then(function(res) {
          if (!res || res.ok === false) return res;
          return fetch(BASE + '/customer_orders?id=eq.' + encodeURIComponent(claimId) +
            '&select=id,shop_id,shop_name,zoho_invoice_number,balance_due,invoice_total', { headers: hdrs() })
            .then(function(r) { return r.ok ? r.json() : []; })
            .then(function(rows) {
              var row = Array.isArray(rows) && rows[0] ? rows[0] : null;
              if (!row) return res;
              var due = parseFloat(row.balance_due != null ? row.balance_due : row.invoice_total) || 0;
              return sbPost('payment_requests', {
                shop_id: row.shop_id != null ? String(row.shop_id) : null,
                shop_name: row.shop_name || null,
                order_ids: [Number(claimId)],
                amount: due,
                invoice_numbers: row.zoho_invoice_number || null,
                status: 'pending',
                customer_note: claimNote || null,
                payment_ref: claimPatch2.payment_ref || null,
                payment_proof_file_id: claimPatch2.payment_proof_file_id || null,
                payment_proof_url: claimPatch2.payment_proof_url || null,
                requested_at: claimPatch2.customer_claimed_at,
                requested_by: b.requested_by || 'customer'
              }).then(function() { return res; }).catch(function() { return res; });
            }).catch(function() { return res; });
        });
      }

      case 'enqueueOrderJob': {
        var job = {
          shop_id: b.shop_id != null ? String(b.shop_id) : null,
          shop_name: b.shop_name || null,
          delivery_date: b.delivery_date || null,
          items: b.items || null,
          qty: b.qty || null,
          item_ids: b.item_ids || null,
          note: b.note || null,
          payload: {
            shop_id: b.shop_id, shop_name: b.shop_name, delivery_date: b.delivery_date,
            items: b.items, qty: b.qty, item_ids: b.item_ids, note: b.note || ''
          },
          status: 'pending',
          last_error: b.last_error || null,
          attempts: 0
        };
        return sbPost('order_jobs', job).then(function(res){
          return { ok: !!(res && res.ok !== false), id: res && res.id };
        }).catch(function(e){
          return { ok: false, error: String(e && e.message || e) };
        });
      }

      case 'getOrderJobs': {
        var ojUrl = BASE + '/order_jobs?select=*&order=created_at.desc&limit=' + encodeURIComponent(String(b.limit || 50));
        if (b.status && b.status !== 'all') ojUrl += '&status=eq.' + encodeURIComponent(String(b.status));
        return fetch(ojUrl, { headers: hdrs() }).then(function(r){ return r.ok ? r.json() : []; }).catch(function(){ return []; });
      }

      case 'retryOrderJob': {
        var jid = b.id;
        if (!jid) return Promise.resolve({ ok: false, error: 'Missing id' });
        return fetch(BASE + '/order_jobs?id=eq.' + encodeURIComponent(jid) + '&select=*', { headers: hdrs() })
          .then(function(r){ return r.ok ? r.json() : []; })
          .then(function(rows){
            var job = Array.isArray(rows) && rows[0] ? rows[0] : null;
            if (!job) return { ok: false, error: 'Job not found' };
            var payload = job.payload || {
              shop_id: job.shop_id, shop_name: job.shop_name, delivery_date: job.delivery_date,
              items: job.items, qty: job.qty, item_ids: job.item_ids, note: job.note
            };
            return api({ action: 'placeCustomerOrder',
              shop_id: payload.shop_id, shop_name: payload.shop_name,
              delivery_date: payload.delivery_date, items: payload.items,
              qty: payload.qty, item_ids: payload.item_ids, note: payload.note || ''
            }).then(function(res){
              var ok = !!(res && res.ok);
              var patch = {
                attempts: (job.attempts || 0) + 1,
                updated_at: new Date().toISOString(),
                status: ok ? 'done' : (((job.attempts || 0) + 1) >= (job.max_attempts || 5) ? 'dead' : 'failed'),
                last_error: ok ? null : String((res && res.error) || 'place failed'),
                finished_at: ok ? new Date().toISOString() : null,
                order_id: ok && res.id ? res.id : job.order_id
              };
              return sbPatch('order_jobs', { id: jid }, patch).then(function(){
                return { ok: ok, error: patch.last_error, status: patch.status };
              });
            });
          });
      }

            case 'enqueueZohoSend': {
        var oid = b.order_id != null ? Number(b.order_id) : null;
        if (!oid) return Promise.resolve({ ok: false, error: 'Missing order_id' });
        return fetch(BASE + '/zoho_send_jobs?order_id=eq.' + oid + '&status=in.(pending,failed,processing)&select=id&limit=1', { headers: hdrs() })
          .then(function(r){ return r.ok ? r.json() : []; })
          .then(function(rows){
            if (Array.isArray(rows) && rows.length) {
              return sbPatch('zoho_send_jobs', { id: rows[0].id }, {
                last_error: b.last_error || null,
                action: b.action || 'create',
                shop_name: b.shop_name || null,
                updated_at: new Date().toISOString(),
                status: 'pending'
              }).then(function(){ return { ok: true, id: rows[0].id, existing: true }; });
            }
            return sbPost('zoho_send_jobs', {
              order_id: oid,
              shop_name: b.shop_name || null,
              action: b.action || 'create',
              status: 'pending',
              last_error: b.last_error || null,
              attempts: 0
            }).then(function(res){ return { ok: true, id: res && res.id }; });
          }).catch(function(e){ return { ok: false, error: String(e && e.message || e) }; });
      }

      case 'getZohoSendJobs': {
        var zUrl = BASE + '/zoho_send_jobs?select=*&order=created_at.desc&limit=' + encodeURIComponent(String(b.limit || 40));
        if (b.status && b.status !== 'all') zUrl += '&status=eq.' + encodeURIComponent(String(b.status));
        return fetch(zUrl, { headers: hdrs() }).then(function(r){ return r.ok ? r.json() : []; }).catch(function(){ return []; });
      }

      case 'markZohoSend': {
        if (!b.id) return Promise.resolve({ ok: false, error: 'Missing id' });
        return sbPatch('zoho_send_jobs', { id: b.id }, {
          status: b.status || 'done',
          last_error: b.last_error || null,
          attempts: b.attempts,
          updated_at: new Date().toISOString(),
          finished_at: (b.status === 'done') ? new Date().toISOString() : null
        }).then(function(){ return { ok: true }; });
      }

            // ── ZOHO BOOKS (TESTING MODE) ─────────────────────────────────────────────
      case 'zohoSyncCustomer':
        console.log('[ZOHO TESTING] Sync customer →', { customer_id: b.customer_id, name: b.name });
        return Promise.resolve({ ok: true, zoho_contact_id: 'TEST-CUST-' + b.customer_id });

      case 'zohoSyncProduct':
        console.log('[ZOHO TESTING] Sync product →', { product_id: b.product_id, name: b.name });
        return Promise.resolve({ ok: true, zoho_item_id: 'TEST-ITEM-' + b.product_id });

      case 'zohoCreateInvoice':
        console.log('[ZOHO TESTING] Create invoice →', {
          customer_id: b.customer_id, shop_name: b.shop_name,
          date: b.date, line_items: b.line_items, order_id: b.order_id
        });
        return Promise.resolve({ ok: true, invoice_id: 'TEST-INV-' + Date.now() });

      case 'logError':
        return sbPost('error_log', {
          page:      b.page      || '',
          action:    b.action2   || '',
          message:   b.message   || '',
          stack:     b.stack     || '',
          user_role: b.user_role || '',
          user_name: b.user_name || ''
        }).catch(function(){ return { ok: false }; });

      default:
        return Promise.resolve({ ok: false, error: 'Unknown action: ' + b.action });
    }
  };

  // ── Global error logger ───────────────────────────────────────────────────────
  window.logError = function(page, action, err) {
    try {
      var role = sessionStorage.getItem('role') || localStorage.getItem('staffRole') || '';
      var name = sessionStorage.getItem('staffName') || localStorage.getItem('staffNamePersist') || '';
      apiPost({
        action:    'logError',
        page:      page || window.location.pathname,
        action2:   action || '',
        message:   err ? (err.message || String(err)) : '',
        stack:     err && err.stack ? err.stack.substring(0, 800) : '',
        user_role: role,
        user_name: name
      }).catch(function(){});
    } catch(e) {}
  };
})();