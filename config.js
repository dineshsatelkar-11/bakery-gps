// ─────────────────────────────────────────────
// BAKED GPS — Central Config
// 1. Create project at https://supabase.com
// 2. Go to Project Settings → API
// 3. Paste your Project URL and anon/public key below
// ─────────────────────────────────────────────

const CONFIG = {
  SUPABASE_URL:      'https://lprcdmwlrrukuhqdekah.supabase.co', // ← paste Project URL
  SUPABASE_ANON_KEY: 'sb_publishable_Tkemd93FwHu4Cg6BcgjLNA_w4cTxqea',                // ← paste anon/public key

  // Bakery HQ location (used for route optimisation in driver app)
  HQ: { lat: 18.60718624307306, lng: 73.92742696886077, name: "IBCAB · Lohegaon" },

  // Legal entity (shown on customer-facing website / app)
  BAKERY_LEGAL_NAME: "IT'S BAKED CRAFT & ARTISANAL BAKERY",
  BAKERY_ADDRESS_LINES: [
    "Ware House No.2, Sr.No.315/1A/7",
    "Nirgudi Road, Lohgaon",
    "Pune - 411047, Maharashtra, India"
  ],
  // Single-line form for compact footers
  BAKERY_ADDRESS: "Ware House No.2, Sr.No.315/1A/7, Nirgudi Road, Lohgaon, Pune - 411047, Maharashtra, India",
  // Customer contact (displayed with legal name + used for WhatsApp)
  BAKERY_PHONE_DISPLAY: "70666 76997",
  BAKERY_PHONE: "7066676997",
  BAKERY_EMAIL: "itsbakedpune5@gmail.com",

  DRIVERS: ['Bharat', 'Anand', 'Vikas', 'Yuvraj', 'Rama'],

  // Customer tracking page contacts
  LOGISTICS_NAME:             "Satelkar's Logistics",
  LOGISTICS_OWNER1_NAME:      'Dinesh Satelkar',
  LOGISTICS_OWNER1_MOBILE:    '8956276855',
  LOGISTICS_OWNER2_NAME:      'Siddhesh Satelkar',
  LOGISTICS_OWNER2_MOBILE:    '9886527036',

  // WhatsApp group link — opened when driver completes all deliveries
  WHATSAPP_GROUP: 'https://chat.whatsapp.com/Bjta1D8WDKe38qPCJGVigp',

  // Customer support WhatsApp number (with country code, digits only e.g. 917066676997)
  BAKERY_WHATSAPP: '917066676997',

  // Driver app translations
  LANG: {
    en: {
      myRoute: 'My Route', myOrders: 'My Orders',
      startRoute: '🚀 Start Route', markDelivered: '✅ Mark Delivered',
      delivered: 'Delivered', pending: 'Pending', loading: 'Loading…',
      captureLocation: 'Capture My Location', confirmSave: 'Confirm & Save',
      noOrders: 'No orders for today.', routeStart: 'Open Route in Google Maps'
    },
    mr: {
      myRoute: 'माझा मार्ग', myOrders: 'माझे ऑर्डर',
      startRoute: '🚀 मार्ग सुरू करा', markDelivered: '✅ डिलिव्हरी केली',
      delivered: 'डिलिव्हर झाले', pending: 'बाकी आहे', loading: 'लोड होत आहे…',
      captureLocation: 'माझे स्थान घ्या', confirmSave: 'जतन करा',
      noOrders: 'आजचे ऑर्डर नाहीत.', routeStart: 'Google Maps मध्ये मार्ग उघडा'
    }
  },

  VERSION: '3.14',

  // Zoho Books — deposit-to account for customer payments created from admin Mark Paid
  // Chart of Accounts → [ 1 ] It's BAKED Craft & Artisanal Bakery
  ZOHO_PAYMENT_ACCOUNT_ID: '3249544000000190499',

  // Failure alerts (Zoho create/sync) → edge function send-failure-alert
  // SMTP secrets live in Supabase only (SMTP_USER, SMTP_PASS, ALERT_TO) — not here
  // Default To/From: itsbakedpune5@gmail.com (set in edge secrets)

  // ── Web Push (VAPID) ───────────────────────────────────────────────────────
  // 1. Open generate-vapid.html in your browser → click Generate → copy Public Key here
  // 2. Private Key goes into Supabase Edge Function secrets (never here)
  VAPID_PUBLIC_KEY: 'BPvVh1WI7_D4I7nzBYap6Psnys82iFG7ekPyZkwIHX2PltC5cAlK7t3XvcKdUJ00_U5ygtzem5OJ0Z8-vEQynu4'   // ← paste public key from generate-vapid.html

};
CONFIG.DRIVE_UPLOAD_URL = 'https://script.google.com/macros/s/AKfycbxVF8UuOIgL-r9BsNG_FmdcdgqFO1MpZMiNImsPQtHjH3i-QLRctU047Y7RazLpK9z9Ug/exec';
// Smart redirect — uses clean URLs on Vercel, .html locally (IntelliJ / file server)
function goto(page) {
  var isLocal = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
  window.location.href = isLocal ? (page ? page + '.html' : 'index.html') : (page ? '/' + page : '/');
}
