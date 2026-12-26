import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js';
import {
  getAuth,
  onAuthStateChanged,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  sendEmailVerification,
  sendPasswordResetEmail,
  signOut,
  EmailAuthProvider,
  reauthenticateWithCredential,
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js';
import {
  getFirestore,
  collection,
  doc,
  addDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  getDoc,
  getDocs,
  query,
  where,
  orderBy,
  limit,
  onSnapshot,
  serverTimestamp,
  writeBatch,
  runTransaction,
  getCountFromServer,
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';
import { firebaseConfig, ADMIN_EMAIL, APP_DOWNLOAD_URL, VISION_API_KEY } from './firebase-config.js';

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

/* ---------- Customer phone/email identifier ----------
   Firebase Auth here is Email/Password only. A customer who signs up with
   a Bangladeshi mobile number therefore gets an internal, non-deliverable
   pseudo-email (pb-<phone>@phone.pocket-bazar.app) as the Firebase Auth
   email; the customer's real login ID remains the phone number itself.
   Login derives the pseudo-email from the typed phone number, so no
   public phone->account lookup collection (an enumeration risk) and no
   SMS cost are needed. The Firestore profile keeps email == the Firebase
   Auth email, which the published firestore.rules require, and stores the
   human-facing identifier separately in loginId/identifierType/phone. */
const PHONE_AUTH_DOMAIN = 'phone.pocket-bazar.app';

function normalizeBdPhone(value) {
  let phone = String(value ?? '')
    .replace(/[০-৯]/g, (digit) => '০১২৩৪৫৬৭৮৯'.indexOf(digit))
    .replace(/[\s\-()]/g, '');
  if (phone.startsWith('+880')) phone = '0' + phone.slice(4);
  else if (phone.startsWith('880')) phone = '0' + phone.slice(3);
  return phone;
}

function isBdPhone(value) {
  return /^01[3-9]\d{8}$/.test(normalizeBdPhone(value));
}

function phoneAuthEmail(phone) {
  return `pb-${normalizeBdPhone(phone)}@${PHONE_AUTH_DOMAIN}`;
}

function parseCustomerIdentifier(value) {
  const raw = String(value ?? '').trim();
  if (raw.includes('@')) {
    const email = raw.toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(email)) {
      const error = new Error('invalid-customer-identifier');
      error.code = 'pocket-bazar/invalid-customer-identifier';
      throw error;
    }
    return {
      type: 'email',
      loginId: email,
      authEmail: email,
      phone: '',
      contactEmail: email,
    };
  }
  const phone = normalizeBdPhone(raw);
  if (!/^01[3-9]\d{8}$/.test(phone)) {
    const error = new Error('invalid-customer-identifier');
    error.code = 'pocket-bazar/invalid-customer-identifier';
    throw error;
  }
  return {
    type: 'phone',
    loginId: phone,
    authEmail: phoneAuthEmail(phone),
    phone,
    contactEmail: '',
  };
}

const ORDER_LABELS = {
  pending: 'অর্ডার গৃহীত (Pending)',
  confirmed: 'নিশ্চিতকৃত (Confirmed)',
  packed: 'প্যাকিং সম্পন্ন (Packed)',
  shipped: 'ডেলিভারিতে পাঠানো হয়েছে (Shipped)',
  delivered: 'ডেলিভারি সম্পন্ন (Delivered)',
  cancelled: 'বাতিল (Cancelled)',
};
const ORDER_CODES = Object.fromEntries(
  Object.entries(ORDER_LABELS).map(([code, label]) => [label, code]),
);

let publicProducts = [];
let categoryProducts = {};
let loadedProductScopes = new Set();
let extraProducts = [];
let searchedProducts = [];
let supportMessages = [];
let coupons = [];
let users = [];
let fallbackVendors = [];
let vendorFallbackStarted = false;
let orders = [];
let auditLogs = [];
let session = null;
let profile = null;
let roleUnsubscribers = [];
let authGeneration = 0;
let seedAttempted = false;
let suppressAuthNotice = false;
let authOperationDepth = 0;

function clean(value) {
  if (Array.isArray(value)) return value.map(clean);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (['password', 'passHash', 'salt', 'id'].includes(key)) continue;
      if (item === undefined) continue;
      out[key] = clean(item);
    }
    return out;
  }
  return value;
}

function docData(snapshot) {
  const data = snapshot.data() || {};
  const out = { ...data, id: snapshot.id };
  for (const key of ['createdAt', 'updatedAt']) {
    if (data[key]?.toDate) out[key] = data[key].toDate().toISOString();
  }
  return out;
}

function orderData(snapshot) {
  const out = docData(snapshot);
  out.orderCode = out.orderCode || out.id;
  out.statusCode = ORDER_CODES[out.status] || out.status || 'pending';
  out.status = out.statusLabel || ORDER_LABELS[out.statusCode] || out.status;
  out.date = out.date || (out.createdAt
    ? new Date(out.createdAt).toLocaleDateString('bn-BD')
    : '');
  return out;
}

// Bulk import-এর ছবি: শুধু ছোট base64 data URL (index.html-এর
// isValidBulkProductImage-এর সঙ্গে মিলিয়ে); external URL নয়।
const BULK_MAX_IMAGE_CHARS = 150000;
function isValidBulkImage(v) {
  return typeof v === 'string' && v.length <= BULK_MAX_IMAGE_CHARS
    && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(v);
}

// writeBatch ভাগ: সংখ্যার সীমার পাশাপাশি মোট আকারেরও সীমা (~4 MB), কারণ
// base64 ছবিসহ বড় batch Firestore request সীমা ছাড়িয়ে fail করতে পারে।
function bulkChunks(items, maxCount, maxChars = 4000000) {
  const chunks = [];
  let current = [];
  let chars = 0;
  for (const item of items) {
    const size = (typeof item?.image === 'string' ? item.image.length : 0) + 1000;
    if (current.length && (current.length >= maxCount || chars + size > maxChars)) {
      chunks.push(current);
      current = [];
      chars = 0;
    }
    current.push(item);
    chars += size;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

function mergedProducts() {
  const byId = new Map();
  for (const product of [...publicProducts, ...Object.values(categoryProducts).flat(), ...searchedProducts, ...extraProducts]) byId.set(product.id, product);
  return [...byId.values()].sort((a, b) =>
    String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

// অ্যাডমিনের দোকানদার তালিকা: মূল `users` feed থেকে, আর feedটি published
// rules-এ আটকে গেলে publicShops fallback থেকে (নিচে দেখুন)। Pending আগে,
// তারপর নতুন থেকে পুরোনো।
function mergedVendors() {
  const byId = new Map();
  for (const v of users.filter((u) => u.role === 'vendor')) byId.set(v.id, v);
  for (const v of fallbackVendors) if (!byId.has(v.id)) byId.set(v.id, v);
  const rank = { pending: 0, approved: 1, suspended: 2 };
  return [...byId.values()].sort((a, b) =>
    ((rank[a.status] ?? 3) - (rank[b.status] ?? 3))
    || String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

function publish() {
  window.PBApp?.applyData({
    products: mergedProducts(),
    vendors: mergedVendors(),
    customers: users.filter((u) => u.role === 'customer'),
    orders,
    auditLogs,
    supportMessages,
    coupons,
    session,
    profile,
  });
}

function listen(q, onData, label) {
  return onSnapshot(q, onData, (error) => {
    console.warn(`Pocket Bazar ${label} subscription failed`, error?.code || error);
    window.PBApp?.firebaseNotice?.(
      'Firebase থেকে কিছু তথ্য পড়া যায়নি। Firestore rules Publish করা হয়েছে কি না যাচাই করুন।',
    );
  });
}

// Phase 1 optional collections (helpline/coupons): until Chief publishes the
// updated firestore.rules these subscriptions fail; stay silent instead of
// showing a rules error on every admin login.
function listenOptional(q, onData, label) {
  return onSnapshot(q, onData, (error) => {
    console.warn(`Pocket Bazar ${label} unavailable (rules publish pending?)`, error?.code || error);
  });
}

/* ---------- Admin vendors fallback ----------
   মূল `users` collection read published rules-এ permission-denied হলে
   (rules-এর পুরোনো কপি Publish থাকলে এমন হয়) অ্যাডমিন প্যানেলে কোনো
   দোকানদারই দেখা যায় না — অথচ দোকানগুলো আছেই। publicShops design
   অনুযায়ীই public (শুধু দোকানের নাম/অবস্থা/ঠিকানা; ফোন/ইমেইল/TrxID
   কখনো নয়), তাই সেখান থেকে তালিকা সাজিয়ে প্রতিটি দোকানের private
   প্রোফাইল আলাদা admin getDoc দিয়ে enrich করার চেষ্টা করা হয়। সেটাও
   denied হলে দোকানটি public তথ্য নিয়েই তালিকায় থাকে — approve/suspend
   তখন নিজের আসল error দেখাবে, নীরবে হারিয়ে যাবে না। private `users`
   collection public করা হয়নি; নিরাপত্তা আগের মতোই। */
function startAdminVendorFallback() {
  if (vendorFallbackStarted) return;
  vendorFallbackStarted = true;
  const unsub = onSnapshot(collection(db, 'publicShops'), async (snap) => {
    const shops = snap.docs.map(docData);
    fallbackVendors = await Promise.all(shops.map(async (shop) => {
      const id = shop.vendorId || shop.id;
      const base = {
        id,
        role: 'vendor',
        storeName: shop.storeName || '',
        status: shop.status || 'pending',
        address: shop.shopAddress || '',
        shopAddress: shop.shopAddress || '',
        createdAt: shop.createdAt || '',
        publicOnly: true,
      };
      try {
        const profileSnap = await getDoc(doc(db, 'users', id));
        if (profileSnap.exists()) return { ...docData(profileSnap), role: 'vendor' };
      } catch { /* private profile read denied by the published rules */ }
      return base;
    }));
    publish();
  }, (error) => {
    console.warn('Pocket Bazar publicShops fallback failed', error?.code || error);
  });
  roleUnsubscribers.push(unsub);
}

/* ---------- Phase 1: Bangla/English search index fields ----------
   Every new/updated product stores `keywords` (lowercase tokens + BN/EN
   synonyms) and `searchLower`, so search is an on-demand
   array-contains query (limit 60) instead of loading the whole catalogue.
   Existing products get the fields from the admin "search index backfill"
   button (one-time); until then name/searchLower prefix queries and
   category loads still find legacy products. */
const SEARCH_EXPANSIONS = {
  'মোবাইল': ['স্মার্টফোন', 'ফোন', 'smartphone', 'phone', 'mobile'],
  'ফোন': ['স্মার্টফোন', 'মোবাইল', 'smartphone', 'phone'],
  'mobile': ['মোবাইল', 'স্মার্টফোন', 'smartphone', 'phone'],
  'phone': ['মোবাইল', 'স্মার্টফোন', 'smartphone'],
  'smartphone': ['মোবাইল', 'স্মার্টফোন', 'phone'],
  'ঔষধ': ['ওষুধ', 'প্যারাসিটামল', 'স্যালাইন', 'ফার্মা', 'medicine', 'paracetamol'],
  'ওষুধ': ['ঔষধ', 'প্যারাসিটামল', 'স্যালাইন', 'medicine', 'paracetamol'],
  'medicine': ['ঔষধ', 'ওষুধ', 'প্যারাসিটামল', 'paracetamol'],
  'paracetamol': ['প্যারাসিটামল', 'ঔষধ'],
  'প্যারাসিটামল': ['paracetamol', 'ঔষধ'],
  'জামা': ['শার্ট', 'কুর্তি', 'পোশাক', 'shirt', 'kurti'],
  'পোশাক': ['শার্ট', 'কুর্তি', 'জামা', 'shirt', 'kurti', 'fashion'],
  'কাপড়': ['শার্ট', 'কুর্তি', 'পোশাক', 'শাড়ি'],
  'shirt': ['শার্ট', 'জামা'], 'শার্ট': ['shirt', 'জামা'],
  'kurti': ['কুর্তি', 'জামা'], 'কুর্তি': ['kurti', 'জামা'],
  'saree': ['শাড়ি', 'জামদানি'], 'শাড়ি': ['saree', 'জামদানি'],
  'shoe': ['জুতা', 'shoes'], 'shoes': ['জুতা', 'shoe'], 'জুতা': ['shoe', 'shoes'],
  'watch': ['ঘড়ি', 'স্মার্টওয়াচ'], 'ঘড়ি': ['watch'],
  'bag': ['ব্যাগ'], 'ব্যাগ': ['bag'],
  'rice': ['চাল'], 'চাল': ['rice'],
  'oil': ['তেল'], 'তেল': ['oil'],
  'honey': ['মধু'], 'মধু': ['honey'],
  'tea': ['চা'], 'চা': ['tea'],
  'sugar': ['চিনি'], 'চিনি': ['sugar'],
  'milk': ['দুধ'], 'দুধ': ['milk'],
  'egg': ['ডিম', 'eggs'], 'ডিম': ['egg'],
  'fish': ['মাছ'], 'মাছ': ['fish'],
  'meat': ['মাংস'], 'মাংস': ['meat'],
  'perfume': ['পারফিউম', 'আতর', 'সুগন্ধি'], 'পারফিউম': ['perfume'], 'আতর': ['perfume', 'attar'],
  'laptop': ['ল্যাপটপ', 'কম্পিউটার'], 'ল্যাপটপ': ['laptop'],
  'tv': ['টেলিভিশন', 'টিভি'], 'টিভি': ['tv', 'টেলিভিশন'],
  'fridge': ['ফ্রিজ', 'রেফ্রিজারেটর'], 'ফ্রিজ': ['fridge'],
  'fan': ['ফ্যান'], 'ফ্যান': ['fan'],
  'baby': ['বেবি', 'শিশু', 'ডায়াপার'], 'ডায়াপার': ['diaper', 'baby'], 'diaper': ['ডায়াপার'],
  'বাইক': ['মোটরসাইকেল', 'motorcycle'], 'মোটরসাইকেল': ['বাইক', 'motorcycle', 'স্পেয়ার'],
  'motorcycle': ['মোটরসাইকেল', 'বাইক'],
  'charger': ['চার্জার'], 'চার্জার': ['charger'],
  'earbuds': ['ইয়ারবাডস', 'হেডফোন'], 'হেডফোন': ['headphone', 'earbuds'],
  'soap': ['সাবান', 'সোপ'], 'সাবান': ['soap'],
  'shampoo': ['শ্যাম্পু'], 'শ্যাম্পু': ['shampoo'],
  'blanket': ['কম্বল'], 'কম্বল': ['blanket'],
  'jacket': ['জ্যাকেট', 'হুডি'], 'জ্যাকেট': ['jacket'],
};

function buildSearchFields(product) {
  const text = [
    product?.name, product?.vendor, product?.description, product?.badge,
    product?.categoryId,
    product?.pharma?.generic, product?.pharma?.manufacturer,
  ].filter(Boolean).join(' ');
  const searchLower = text.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 500);
  const keywords = new Set();
  for (const token of searchLower.split(/[^\p{L}\p{M}\p{N}]+/u)) {
    if (token.length < 2) continue;
    keywords.add(token);
    for (const extra of SEARCH_EXPANSIONS[token] || []) keywords.add(extra);
    if (keywords.size >= 60) break;
  }
  return { keywords: [...keywords].slice(0, 60), searchLower };
}

function couponDiscountFor(coupon, subtotal) {
  const base = Math.max(0, Number(subtotal) || 0);
  let discount = coupon?.type === 'percent'
    ? Math.round(base * Math.min(100, Math.max(0, Number(coupon.value) || 0)) / 100)
    : Math.round(Math.max(0, Number(coupon.value) || 0));
  const capAmount = Number(coupon?.maxDiscount) || 0;
  if (capAmount > 0) discount = Math.min(discount, capAmount);
  return Math.max(0, Math.min(discount, base));
}

function couponProblem(coupon, subtotal) {
  if (!coupon) return 'কুপন কোডটি পাওয়া যায়নি।';
  if (coupon.active !== true) return 'কুপনটি এখন চালু নেই।';
  if (coupon.expiresAt && String(coupon.expiresAt) < new Date().toISOString().slice(0, 10)) {
    return 'কুপনটির মেয়াদ শেষ হয়ে গেছে।';
  }
  if ((Number(coupon.minSubtotal) || 0) > (Number(subtotal) || 0)) {
    return `এই কুপনের জন্য কমপক্ষে ৳${Number(coupon.minSubtotal)} কেনাকাটা লাগবে।`;
  }
  if ((Number(coupon.usageLimit) || 0) > 0
    && (Number(coupon.usedCount) || 0) >= Number(coupon.usageLimit)) {
    return 'কুপনটির ব্যবহারের সীমা শেষ হয়ে গেছে।';
  }
  return '';
}

function clearRoleSubscriptions() {
  roleUnsubscribers.forEach((unsubscribe) => {
    try { unsubscribe(); } catch { /* already closed */ }
  });
  roleUnsubscribers = [];
}

async function isAdminUser(user) {
  if (!user) return false;
  const token = await user.getIdTokenResult();
  return token.claims.admin === true
    || ((user.email || '').toLowerCase() === ADMIN_EMAIL && user.emailVerified);
}

async function ensureAdminProfile(user) {
  const ref = doc(db, 'users', user.uid);
  const snap = await getDoc(ref);
  if (!snap.exists()) {
    await setDoc(ref, {
      uid: user.uid,
      email: user.email.toLowerCase(),
      name: 'অ্যাডমিনিস্ট্রেটর',
      phone: '',
      role: 'admin',
      status: 'active',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return (await getDoc(ref)).data();
  }
  return snap.data();
}

async function maybeSeedOfficialProducts(force = false) {
  if (seedAttempted && !force) return 0;
  seedAttempted = true;
  const existing = await getDocs(query(collection(db, 'products'), limit(1)));
  if (!existing.empty) return 0;
  const seeds = window.PBApp?.getSeedProducts?.() || [];
  if (!seeds.length) { seedAttempted = false; return 0; }
  const batch = writeBatch(db);
  for (const seed of seeds) {
    const { id, ...rest } = seed;
    batch.set(doc(collection(db, 'products')), {
      ...clean(rest),
      vendorId: 'official',
      vendor: 'পকেট বাজার অফিশিয়াল',
      vendorStatus: 'official',
      status: 'active',
      ...buildSearchFields(rest),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  }
  await batch.commit();
  return seeds.length;
}

async function handleAuthUser(user, generation) {
  clearRoleSubscriptions();
  extraProducts = [];
  users = [];
  fallbackVendors = [];
  vendorFallbackStarted = false;
  orders = [];
  auditLogs = [];
  supportMessages = [];
  coupons = [];
  session = null;
  profile = null;
  publish();
  if (!user) return;

  // অ্যাডমিন সেশনে listeners শুরুর আগে ID token জোর করে রিফ্রেশ: rules
  // token-এর email_verified/admin claim দেখে যাচাই করে; ক্যাশে থাকা
  // পুরোনো token-এ claim হালনাগাদ না থাকলে admin collection read
  // permission-denied হতে পারে।
  if ((user.email || '').toLowerCase() === ADMIN_EMAIL) {
    await user.getIdToken(true).catch(() => {});
    if (generation !== authGeneration) return;
  }

  const admin = await isAdminUser(user);
  if (generation !== authGeneration) return;

  if (admin) {
    profile = { ...(await ensureAdminProfile(user)), id: user.uid };
    if (generation !== authGeneration) return;
    session = { role: 'admin', id: user.uid, email: user.email };
    roleUnsubscribers.push(
      onSnapshot(collection(db, 'users'), (snap) => {
        users = snap.docs.map(docData);
        publish();
      }, (error) => {
        console.warn('Pocket Bazar users subscription failed', error?.code || error);
        window.PBApp?.firebaseNotice?.(
          'Firebase থেকে কিছু তথ্য পড়া যায়নি। Firestore rules Publish করা হয়েছে কি না যাচাই করুন।',
        );
        // মূল feed আটকে গেলে দোকানদার তালিকা যেন খালি না দেখায়।
        startAdminVendorFallback();
      }),
      listen(collection(db, 'products'), (snap) => {
        extraProducts = snap.docs.map(docData);
        publish();
        maybeSeedOfficialProducts().catch((error) =>
          console.warn('Pocket Bazar seed failed', error?.code || error));
      }, 'admin products'),
      listen(query(collection(db, 'orders'), orderBy('createdAt', 'desc')), (snap) => {
        orders = snap.docs.map(orderData);
        publish();
      }, 'admin orders'),
      listen(
        query(collection(db, 'auditLogs'), orderBy('createdAt', 'desc'), limit(100)),
        (snap) => {
          auditLogs = snap.docs.map(docData);
          publish();
        },
        'audit logs',
      ),
      listenOptional(
        query(collection(db, 'supportMessages'), orderBy('createdAt', 'desc'), limit(100)),
        (snap) => { supportMessages = snap.docs.map(docData); publish(); },
        'support messages',
      ),
      listenOptional(
        query(collection(db, 'coupons'), limit(100)),
        (snap) => { coupons = snap.docs.map(docData); publish(); },
        'coupons',
      ),
    );
    publish();
    return;
  }

  const snap = await getDoc(doc(db, 'users', user.uid));
  if (generation !== authGeneration) return;
  if (!snap.exists()) {
    // Registration creates the Auth user before the Firestore profile.
    // Do not sign that user out while the profile write is still running.
    if (authOperationDepth > 0) return;
    if (!suppressAuthNotice) {
      window.PBApp?.firebaseNotice?.('এই অ্যাকাউন্টের প্রোফাইল পাওয়া যায়নি। আবার নিবন্ধন করুন।');
    }
    await signOut(auth);
    return;
  }

  profile = { ...snap.data(), id: user.uid };
  const allowed =
    (profile.role === 'customer' && profile.status === 'active')
    || (profile.role === 'vendor' && ['pending', 'approved'].includes(profile.status));

  if (!allowed) {
    if (authOperationDepth > 0) return;
    if (!suppressAuthNotice) {
      const message = 'অ্যাকাউন্টটি সাময়িক বন্ধ আছে।';
      window.PBApp?.firebaseNotice?.(message);
    }
    profile = null;
    await signOut(auth);
    return;
  }

  session = { role: profile.role, id: user.uid, email: user.email };
  users = [profile];

  if (profile.role === 'customer') {
    roleUnsubscribers.push(listen(
      query(collection(db, 'orders'), where('customerId', '==', user.uid)),
      (snap) => {
        orders = snap.docs.map(orderData)
          .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        publish();
      },
      'customer orders',
    ));
  }

  if (profile.role === 'vendor') {
    roleUnsubscribers.push(
      listen(
        query(collection(db, 'products'), where('vendorId', '==', user.uid)),
        (snap) => {
          extraProducts = snap.docs.map(docData);
          publish();
        },
        'vendor products',
      ),
    );
    // অনুমোদনের আগে অর্ডার আসতে পারে না; orders rules-ও শুধু approved
    // vendor-কে পড়তে দেয়, তাই pending অবস্থায় এই subscription নয়।
    if (profile.status === 'approved') {
      roleUnsubscribers.push(listen(
        query(collection(db, 'orders'), where('vendorIds', 'array-contains', user.uid)),
        (snap) => {
          orders = snap.docs.map(orderData)
            .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
          publish();
        },
        'vendor orders',
      ));
    }
  }
  publish();
}

// Public catalogue is readable without login; rules expose active items only.
// Quota-saving (Chief approved 2026-12-17): homepage loads first 60 active
// products only; a category's products load on demand when it is selected
// (see api.loadCategoryProducts). Visible structure unchanged.
listen(
  query(collection(db, 'products'), where('status', '==', 'active'), limit(60)),
  (snap) => {
    publicProducts = snap.docs.map(docData);
    publish();
  },
  'public products',
);

onAuthStateChanged(auth, (user) => {
  const generation = ++authGeneration;
  handleAuthUser(user, generation).catch((error) => {
    console.warn('Pocket Bazar auth handling failed', error?.code || error);
    if (!suppressAuthNotice) {
      window.PBApp?.firebaseNotice?.(
        'Firebase লগইন সম্পন্ন হয়নি। Email/Password চালু ও rules Publish করা আছে কি না যাচাই করুন।',
      );
    }
  });
});

async function createProfile(user, profileData) {
  const data = {
    ...clean(profileData),
    uid: user.uid,
    email: user.email.toLowerCase(),
    authEmail: user.email.toLowerCase(),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  await setDoc(doc(db, 'users', user.uid), data);
  return { ...data, id: user.uid };
}

const api = {
  ADMIN_EMAIL,
  APP_DOWNLOAD_URL,
  VISION_API_KEY,

  async getPublicShop(vendorId) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(String(vendorId || ''))) return null;
    try {
      const snap = await getDoc(doc(db, 'publicShops', vendorId));
      if (!snap.exists()) return null;
      const shop = docData(snap);
      return shop.status === 'approved' ? shop : null;
    } catch {
      return null;
    }
  },
  currentUser: () => auth.currentUser,
  normalizeBdPhone,
  isBdPhone,

  // Quota-saving on-demand loads: one category (or one vendor shop) at a
  // time, cached for the session so re-selecting costs no extra reads.
  async loadCategoryProducts(categoryId) {
    const id = String(categoryId || '');
    if (!id || id === 'all' || loadedProductScopes.has('cat:' + id)) return;
    loadedProductScopes.add('cat:' + id);
    try {
      const snap = await getDocs(query(
        collection(db, 'products'),
        where('status', '==', 'active'),
        where('categoryId', '==', id),
        limit(200),
      ));
      categoryProducts['cat:' + id] = snap.docs.map(docData);
      publish();
    } catch (error) {
      loadedProductScopes.delete('cat:' + id);
      console.warn('Pocket Bazar category load failed', error?.code || error);
    }
  },

  async loadVendorProducts(vendorId) {
    const id = String(vendorId || '');
    if (!id || loadedProductScopes.has('vendor:' + id)) return;
    loadedProductScopes.add('vendor:' + id);
    try {
      const snap = await getDocs(query(
        collection(db, 'products'),
        where('status', '==', 'active'),
        where('vendorId', '==', id),
        limit(200),
      ));
      categoryProducts['vendor:' + id] = snap.docs.map(docData);
      publish();
    } catch (error) {
      loadedProductScopes.delete('vendor:' + id);
      console.warn('Pocket Bazar vendor load failed', error?.code || error);
    }
  },

  async registerCustomer(identifier, password, profileData) {
    // identifier: the customer's mobile number OR email (Chief, 2026-12-24).
    // New customers are 'active' immediately — no approval wait.
    const parsed = parseCustomerIdentifier(identifier);
    suppressAuthNotice = true;
    authOperationDepth += 1;
    try {
      let credential;
      try {
        credential = await createUserWithEmailAndPassword(auth, parsed.authEmail, password);
      } catch (error) {
        if (error?.code === 'auth/email-already-in-use') {
          const inUse = new Error('customer-identifier-in-use');
          inUse.code = 'pocket-bazar/customer-identifier-in-use';
          throw inUse;
        }
        throw error;
      }
      const created = await createProfile(credential.user, {
        ...profileData,
        role: 'customer',
        status: 'active',
        identifierType: parsed.type,
        loginId: parsed.loginId,
        phone: parsed.phone,
        contactEmail: parsed.contactEmail,
      });
      // Phone accounts use a non-deliverable pseudo-email; only real
      // email accounts can receive a verification message.
      if (parsed.type === 'email') {
        sendEmailVerification(credential.user).catch(() => {});
      }
      return created;
    } finally {
      authOperationDepth -= 1;
      suppressAuthNotice = false;
      if (auth.currentUser) {
        const generation = ++authGeneration;
        handleAuthUser(auth.currentUser, generation).catch(() => {});
      }
    }
  },

  async registerVendor(email, password, profileData) {
    suppressAuthNotice = true;
    authOperationDepth += 1;
    try {
      const credential = await createUserWithEmailAndPassword(auth, email, password);
      const uid = credential.user.uid;
      const shopPath = `?vendor=${uid}`;
      const profile = {
        ...clean(profileData),
        uid,
        email: credential.user.email.toLowerCase(),
        role: 'vendor',
        status: 'pending',
        shopPath,
        qrCode: shopPath,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      const batch = writeBatch(db);
      batch.set(doc(db, 'users', uid), profile);
      batch.set(doc(db, 'publicShops', uid), {
        vendorId: uid,
        storeName: String(profileData.storeName || '').slice(0, 50),
        status: 'pending',
        shopPath,
        shopAddress: String(profileData.address || '').slice(0, 200),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
      const created = { ...profile, id: uid };
      sendEmailVerification(credential.user).catch(() => {});
      await signOut(auth);
      return created;
    } finally {
      authOperationDepth -= 1;
      suppressAuthNotice = false;
      if (auth.currentUser) {
        const generation = ++authGeneration;
        handleAuthUser(auth.currentUser, generation).catch(() => {});
      }
    }
  },

  async login(identifier, password, expectedRole) {
    // Customers may type their mobile number OR their email; the phone
    // form is converted to the account's internal pseudo-email here.
    // Vendor/admin callers keep the original email-only behaviour.
    const authEmail = expectedRole === 'customer'
      ? parseCustomerIdentifier(identifier).authEmail
      : String(identifier || '').trim().toLowerCase();
    suppressAuthNotice = true;
    authOperationDepth += 1;
    try {
      const credential = await signInWithEmailAndPassword(auth, authEmail, password);
      const snap = await getDoc(doc(db, 'users', credential.user.uid));
      const found = snap.exists() ? { ...snap.data(), id: credential.user.uid } : null;
      const allowed = found
        && found.role === expectedRole
        && ((expectedRole === 'customer' && found.status === 'active')
          || (expectedRole === 'vendor' && ['pending', 'approved'].includes(found.status)));
      if (!allowed) {
        await signOut(auth);
        const error = new Error('role-or-status-mismatch');
        error.code = 'pocket-bazar/account-not-allowed';
        throw error;
      }
      return found;
    } finally {
      authOperationDepth -= 1;
      suppressAuthNotice = false;
      if (auth.currentUser) {
        const generation = ++authGeneration;
        handleAuthUser(auth.currentUser, generation).catch(() => {});
      }
    }
  },

  async setupAdmin(email, password) {
    if (email.toLowerCase() !== ADMIN_EMAIL) {
      const error = new Error('not-admin-email');
      error.code = 'pocket-bazar/not-admin-email';
      throw error;
    }
    suppressAuthNotice = true;
    authOperationDepth += 1;
    try {
      let user;
      try {
        user = (await createUserWithEmailAndPassword(auth, email, password)).user;
      } catch (error) {
        if (error?.code !== 'auth/email-already-in-use') throw error;
        user = (await signInWithEmailAndPassword(auth, email, password)).user;
      }
      if (!user.emailVerified) await sendEmailVerification(user);
      const verified = user.emailVerified;
      await signOut(auth);
      return { email: user.email, verified };
    } finally {
      authOperationDepth -= 1;
      suppressAuthNotice = false;
      if (auth.currentUser) {
        const generation = ++authGeneration;
        handleAuthUser(auth.currentUser, generation).catch(() => {});
      }
    }
  },

  async loginAdmin(email, password) {
    if (email.toLowerCase() !== ADMIN_EMAIL) {
      const error = new Error('not-admin-email');
      error.code = 'pocket-bazar/not-admin-email';
      throw error;
    }
    suppressAuthNotice = true;
    authOperationDepth += 1;
    try {
      const credential = await signInWithEmailAndPassword(auth, email, password);
      await credential.user.reload();
      if (!credential.user.emailVerified) {
        await sendEmailVerification(credential.user).catch(() => {});
        await signOut(auth);
        const error = new Error('admin-email-not-verified');
        error.code = 'pocket-bazar/admin-email-not-verified';
        throw error;
      }
      return credential.user;
    } finally {
      authOperationDepth -= 1;
      suppressAuthNotice = false;
      if (auth.currentUser) {
        const generation = ++authGeneration;
        handleAuthUser(auth.currentUser, generation).catch(() => {});
      }
    }
  },

  // অ্যাডমিন প্যানেলে প্রতিবার ঢোকার আগে পাসওয়ার্ড আবার যাচাই (owner rule 2026-12-13)
  async reauthenticateAdmin(password) {
    const user = auth.currentUser;
    if (!user || (user.email || '').toLowerCase() !== ADMIN_EMAIL) {
      const error = new Error('not-admin-email');
      error.code = 'pocket-bazar/not-admin-email';
      throw error;
    }
    const credential = EmailAuthProvider.credential(user.email, password);
    await reauthenticateWithCredential(user, credential);
    return true;
  },

  async logout() {
    await signOut(auth);
  },

  async seedOfficialProducts() {
    return maybeSeedOfficialProducts(true);
  },

  async resetPassword(email) {
    await sendPasswordResetEmail(auth, String(email || '').trim().toLowerCase());
    return true;
  },

  // Password reset for customers: email accounts get the Firebase reset
  // link. Phone accounts have no inbox (pseudo-email), so report that
  // honestly instead of pretending a link was sent.
  async resetCustomerPassword(identifier) {
    const parsed = parseCustomerIdentifier(identifier);
    if (parsed.type === 'phone') {
      const error = new Error('phone-password-reset-unavailable');
      error.code = 'pocket-bazar/phone-password-reset-unavailable';
      throw error;
    }
    await sendPasswordResetEmail(auth, parsed.authEmail);
    return true;
  },

  // Honest total for the count badge without loading the catalogue:
  // one aggregate count query (cached by the UI for a few hours).
  async getActiveProductCount() {
    const snap = await getCountFromServer(
      query(collection(db, 'products'), where('status', '==', 'active')),
    );
    return snap.data().count;
  },

  // On-demand search: keyword array-contains + legacy name/searchLower
  // prefix queries, each capped at 60. Never loads the full catalogue.
  async searchProducts(terms, categoryIds = []) {
    const cleanTerms = [...new Set((terms || [])
      .map((t) => String(t || '').toLowerCase().trim())
      .filter((t) => t.length >= 2))].slice(0, 6);
    const found = new Map();
    const jobs = [];
    for (const term of cleanTerms) {
      jobs.push(getDocs(query(
        collection(db, 'products'),
        where('status', '==', 'active'),
        where('keywords', 'array-contains', term),
        limit(60),
      )).then((snap) => snap.docs.forEach((d) => found.set(d.id, docData(d)))));
      jobs.push(getDocs(query(
        collection(db, 'products'),
        where('status', '==', 'active'),
        where('searchLower', '>=', term),
        where('searchLower', '<', term + '\uf8ff'),
        limit(60),
      )).then((snap) => snap.docs.forEach((d) => found.set(d.id, docData(d)))));
    }
    await Promise.allSettled(jobs);
    searchedProducts = [...found.values()].filter((p) => p.status === 'active');
    for (const categoryId of [...new Set(categoryIds || [])].slice(0, 3)) {
      await api.loadCategoryProducts(categoryId);
    }
    publish();
    return searchedProducts.length;
  },

  // Admin one-time backfill so existing products get keywords/searchLower.
  // Reads the whole products collection once (admin click only, never home).
  async backfillSearchIndex(onProgress) {
    const user = auth.currentUser;
    if (!user || !(await isAdminUser(user))) {
      const error = new Error('admin-only');
      error.code = 'permission-denied';
      throw error;
    }
    const snap = await getDocs(collection(db, 'products'));
    const docs = snap.docs;
    let updated = 0;
    for (let i = 0; i < docs.length; i += 300) {
      const batch = writeBatch(db);
      for (const d of docs.slice(i, i + 300)) {
        batch.update(d.ref, {
          ...buildSearchFields(d.data()),
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
      updated += Math.min(300, docs.length - i);
      if (typeof onProgress === 'function') onProgress(updated, docs.length);
    }
    return { updated, total: docs.length };
  },

  /* ---------- Helpline (supportMessages) ---------- */
  async sendSupportMessage({ message, name = '', contact = '' }) {
    const user = auth.currentUser;
    const ref = await addDoc(collection(db, 'supportMessages'), {
      uid: user ? user.uid : 'guest',
      name: String(name || '').slice(0, 60),
      contact: String(contact || '').slice(0, 80),
      message: String(message || '').slice(0, 500),
      status: 'new',
      reply: '',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return ref.id;
  },

  async loadMySupportMessages() {
    const user = auth.currentUser;
    if (!user) return [];
    const snap = await getDocs(query(
      collection(db, 'supportMessages'),
      where('uid', '==', user.uid),
      limit(30),
    ));
    return snap.docs.map(docData)
      .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  },

  async updateSupportMessage(id, fields) {
    await updateDoc(doc(db, 'supportMessages', id), {
      ...clean(fields),
      updatedAt: serverTimestamp(),
    });
  },

  /* ---------- Coupons (admin-created; doc id = CODE) ---------- */
  async validateCoupon(code, subtotal) {
    const normalized = String(code || '').trim().toUpperCase();
    if (!/^[A-Z0-9_-]{3,32}$/.test(normalized)) {
      return { ok: false, message: 'সঠিক কুপন কোড দিন।' };
    }
    const snap = await getDoc(doc(db, 'coupons', normalized));
    const coupon = snap.exists() ? { ...snap.data(), id: snap.id } : null;
    const problem = couponProblem(coupon, subtotal);
    if (problem) return { ok: false, message: problem };
    return {
      ok: true,
      code: normalized,
      type: coupon.type,
      value: Number(coupon.value) || 0,
      discount: couponDiscountFor(coupon, subtotal),
    };
  },

  async saveCoupon(coupon) {
    const code = String(coupon?.code || '').trim().toUpperCase();
    if (!/^[A-Z0-9_-]{3,32}$/.test(code)) throw new Error('invalid-coupon-code');
    await setDoc(doc(db, 'coupons', code), {
      code,
      type: coupon.type === 'percent' ? 'percent' : 'fixed',
      value: Math.max(0, Number(coupon.value) || 0),
      minSubtotal: Math.max(0, Number(coupon.minSubtotal) || 0),
      maxDiscount: Math.max(0, Number(coupon.maxDiscount) || 0),
      usageLimit: Math.max(0, Math.floor(Number(coupon.usageLimit) || 0)),
      usedCount: Math.max(0, Math.floor(Number(coupon.usedCount) || 0)),
      expiresAt: coupon.expiresAt ? String(coupon.expiresAt).slice(0, 10) : '',
      active: coupon.active !== false,
      updatedAt: serverTimestamp(),
    }, { merge: true });
    return code;
  },

  async deleteCoupon(code) {
    await deleteDoc(doc(db, 'coupons', String(code || '').trim().toUpperCase()));
  },

  /* ---------- Reviews (delivered orders only; enforced in rules) ---------- */
  async loadProductReviews(productId) {
    const snap = await getDocs(query(
      collection(db, 'reviews'),
      where('productId', '==', String(productId || '')),
      limit(30),
    ));
    return snap.docs.map(docData)
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  },

  async submitReview({ orderId, productId, productName, rating, text, customerName }) {
    const user = auth.currentUser;
    if (!user) throw new Error('login-required');
    const id = `${orderId}_${productId}`;
    await setDoc(doc(db, 'reviews', id), {
      orderId: String(orderId),
      productId: String(productId),
      productName: String(productName || '').slice(0, 120),
      customerId: user.uid,
      customerName: String(customerName || '').slice(0, 60),
      rating: Math.min(5, Math.max(1, Math.round(Number(rating) || 5))),
      text: String(text || '').slice(0, 500),
      updatedAt: serverTimestamp(),
    }, { merge: true });
    return id;
  },

  async createProduct(product) {
    const ref = await addDoc(collection(db, 'products'), {
      ...clean(product),
      ...buildSearchFields(product),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return ref.id;
  },


  // অ্যাডমিন bulk import: অফিশিয়াল পণ্য writeBatch-এ ভাগ করে লেখে
  // (Firestore সীমা প্রতি batch-এ 500; এখানে 400 করে)। লেখার ঠিক আগে
  // Firestore থেকে তাজা তালিকা পড়ে duplicate আবার পরীক্ষা করা হয়,
  // যাতে পুরোনো/অন্য ট্যাবের তথ্যের কারণে দ্বিগুণ পণ্য না হয়।
  async bulkCreateProducts(productsToCreate, onProgress) {
    const user = auth.currentUser;
    if (!user || !(await isAdminUser(user))) {
      const error = new Error('admin-only');
      error.code = 'permission-denied';
      throw error;
    }
    const keyOf = (name, categoryId) => String(categoryId || '').trim() + '|' +
      String(name || '').trim().replace(/\s+/g, ' ').toLowerCase();
    const existing = await getDocs(collection(db, 'products'));
    const seen = new Set();
    existing.forEach((snap) => {
      const data = snap.data() || {};
      if (data.name && data.categoryId) seen.add(keyOf(data.name, data.categoryId));
    });
    const toCreate = [];
    let skippedDuplicates = 0;
    let skippedInvalid = 0;
    for (const item of Array.isArray(productsToCreate) ? productsToCreate : []) {
      const name = String(item?.name || '').trim().slice(0, 150);
      const categoryId = String(item?.categoryId || '').trim().slice(0, 60);
      const price = Number(item?.price);
      // status draft হলে draft-ই লেখা হয় (customer query শুধু active পড়ে,
      // তাই draft customer দেখে না; admin পুরো collection পড়ে বলে দেখে)।
      const statusText = item?.status === null || item?.status === undefined ? ''
        : (typeof item.status === 'string' ? item.status.trim().toLowerCase() : null);
      if (name.length < 2 || !categoryId || !(price > 0 && price <= 9999999)
        || statusText === null || (statusText !== '' && statusText !== 'active' && statusText !== 'draft')) {
        skippedInvalid += 1;
        continue;
      }
      const status = statusText === 'draft' ? 'draft' : 'active';
      const hasImage = item?.image !== null && item?.image !== undefined && item?.image !== '';
      if (hasImage && !isValidBulkImage(item.image)) {
        skippedInvalid += 1;
        continue;
      }
      const key = keyOf(name, categoryId);
      if (seen.has(key)) {
        skippedDuplicates += 1;
        continue;
      }
      seen.add(key);
      const oldPrice = Number(item?.oldPrice);
      toCreate.push({
        categoryId,
        name,
        price: Math.round(price),
        oldPrice: Number.isFinite(oldPrice) && oldPrice > price ? Math.round(oldPrice) : null,
        stock: Math.max(0, Math.min(999999, Math.floor(Number(item?.stock) || 0))),
        emoji: String(item?.emoji || '🎁').slice(0, 8),
        description: String(item?.description || '').slice(0, 500),
        badge: String(item?.badge || 'অফিশিয়াল').slice(0, 30),
        vendorId: 'official',
        vendor: 'পকেট বাজার অফিশিয়াল',
        vendorStatus: 'official',
        status,
        ...(hasImage ? { image: item.image } : {}),
      });
    }
    const chunks = bulkChunks(toCreate, 400);
    const batches = chunks.length;
    let created = 0;
    for (let batchIndex = 1; batchIndex <= chunks.length; batchIndex += 1) {
      const slice = chunks[batchIndex - 1];
      const batch = writeBatch(db);
      slice.forEach((product) => {
        batch.set(doc(collection(db, 'products')), {
          ...clean(product),
          ...buildSearchFields(product),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      });
      await batch.commit();
      created += slice.length;
      if (typeof onProgress === 'function') onProgress(created, toCreate.length, batchIndex, batches);
    }
    return {
      created,
      createdActive: toCreate.filter((x) => x.status === 'active').length,
      createdDraft: toCreate.filter((x) => x.status === 'draft').length,
      skippedDuplicates, skippedInvalid, batches,
    };
  },

  // অ্যাডমিন bulk image update: আগে থাকা পণ্যের শুধু image field বদলায়
  // (অন্য কোনো তথ্য নয়)। বড় base64 বলে batch 100 করে।
  async bulkUpdateProductImages(updates, onProgress) {
    const user = auth.currentUser;
    if (!user || !(await isAdminUser(user))) {
      const error = new Error('admin-only');
      error.code = 'permission-denied';
      throw error;
    }
    const byId = new Map();
    let skippedInvalid = 0;
    for (const item of Array.isArray(updates) ? updates : []) {
      const id = typeof item?.id === 'string' ? item.id.trim() : '';
      if (!id || id.length > 128 || id.includes('/') || !isValidBulkImage(item?.image)) {
        skippedInvalid += 1;
        continue;
      }
      byId.set(id, item.image); // একই id দুবার এলে শেষের ছবিটাই বসবে
    }
    const toUpdate = [...byId.entries()].map(([id, image]) => ({ id, image }));
    const chunks = bulkChunks(toUpdate, 100);
    const batches = chunks.length;
    let updated = 0;
    for (let batchIndex = 1; batchIndex <= chunks.length; batchIndex += 1) {
      const slice = chunks[batchIndex - 1];
      const batch = writeBatch(db);
      slice.forEach(({ id, image }) => {
        batch.update(doc(db, 'products', id), {
          image,
          updatedAt: serverTimestamp(),
        });
      });
      await batch.commit();
      updated += slice.length;
      if (typeof onProgress === 'function') onProgress(updated, toUpdate.length, batchIndex, batches);
    }
    return { updated, skippedInvalid, batches };
  },

  async updateProduct(id, fields) {
    const descriptive = ['name', 'description', 'vendor', 'badge', 'categoryId']
      .some((key) => key in (fields || {}));
    await updateDoc(doc(db, 'products', id), {
      ...clean(fields),
      ...(descriptive && fields.name ? buildSearchFields(fields) : {}),
      updatedAt: serverTimestamp(),
    });
  },

  async deleteProduct(id) {
    await deleteDoc(doc(db, 'products', id));
  },

  async updateUser(id, fields) {
    await updateDoc(doc(db, 'users', id), {
      ...clean(fields),
      updatedAt: serverTimestamp(),
    });
  },

  // দোকানের প্রোফাইল (ছবি, ঠিকানা, এলাকা, ম্যাপ লিংক) ক্রেতাদের দেখানোর জন্য
  // users ও publicShops দুই জায়গাতেই সংরক্ষণ করা হয়।
  async updateShopProfile(uid, fields) {
    const shopPhoto = String(fields.shopPhoto || '');
    const shopAddress = String(fields.shopAddress || '').slice(0, 200);
    const shopArea = String(fields.shopArea || '').slice(0, 80);
    const shopMapUrl = String(fields.shopMapUrl || '').slice(0, 500);
    const profileSnap = await getDoc(doc(db, 'users', uid));
    const profileData = profileSnap.exists() ? profileSnap.data() : {};
    const batch = writeBatch(db);
    batch.update(doc(db, 'users', uid), {
      shopPhoto,
      shopAddress,
      shopArea,
      shopMapUrl,
      updatedAt: serverTimestamp(),
    });
    batch.set(doc(db, 'publicShops', uid), {
      vendorId: uid,
      storeName: String(profileData.storeName || '').slice(0, 50),
      status: profileData.status || 'pending',
      shopPath: `?vendor=${uid}`,
      shopPhoto,
      shopAddress,
      shopArea,
      shopMapUrl,
      updatedAt: serverTimestamp(),
    }, { merge: true });
    await batch.commit();
  },

  async updateVendorStatus(id, status, storeName = '') {
    const batch = writeBatch(db);
    batch.update(doc(db, 'users', id), {
      status,
      updatedAt: serverTimestamp(),
    });
    batch.set(doc(db, 'publicShops', id), {
      vendorId: id,
      ...(storeName ? { storeName: String(storeName).slice(0, 50) } : {}),
      status,
      shopPath: `?vendor=${id}`,
      updatedAt: serverTimestamp(),
    }, { merge: true });
    const vendorProducts = await getDocs(
      query(collection(db, 'products'), where('vendorId', '==', id)),
    );
    vendorProducts.forEach((product) => {
      const fields = {
        vendorStatus: status,
        updatedAt: serverTimestamp(),
      };
      // অনুমোদনের অপেক্ষায় সাজিয়ে রাখা পণ্য অনুমোদন পেলেই লাইভ হবে।
      if (status === 'approved' && product.data().status === 'pending') {
        fields.status = 'active';
      }
      batch.update(product.ref, fields);
    });
    await batch.commit();
  },

  /* ---------- ফ্রি নিবন্ধন + ড্যাশবোর্ড পেমেন্ট (Chief-এর নির্দেশ, ২০২৬-১২-২৬) ----------
     নতুন দোকানদার ফ্রি-তে নিবন্ধন করেন (paymentStatus: 'unpaid')। QR ও
     পণ্য যোগ লক থাকে। ড্যাশবোর্ড থেকে পেমেন্ট মাধ্যম বেছে Send Money করে
     TrxID জমা দিলে paymentStatus 'submitted' হয়; অ্যাডমিন TrxID মিলিয়ে
     অনুমোদন (updateVendorStatus) দিলেই সব চালু হয়। */
  async registerVendorAccount(email, password, profileData) {
    suppressAuthNotice = true;
    authOperationDepth += 1;
    let profileWritten = true;
    try {
      const credential = await createUserWithEmailAndPassword(auth, email, password);
      const uid = credential.user.uid;
      const shopPath = `?vendor=${uid}`;
      const profile = {
        ...clean(profileData),
        uid,
        email: credential.user.email.toLowerCase(),
        role: 'vendor',
        status: 'pending',
        shopPath,
        qrCode: shopPath,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      const batch = writeBatch(db);
      batch.set(doc(db, 'users', uid), profile);
      batch.set(doc(db, 'publicShops', uid), {
        vendorId: uid,
        storeName: String(profileData.storeName || '').slice(0, 50),
        status: 'pending',
        shopPath,
        shopAddress: String(profileData.address || '').slice(0, 200),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      try {
        await batch.commit();
      } catch (error) {
        // প্রোফাইল লেখা rules-এ আটকালে Auth অ্যাকাউন্টটি সাইন-ইন অবস্থায়
        // রেখে দেওয়া হয়, যাতে UI একই অ্যাকাউন্টে পেমেন্টসহ প্রোফাইল
        // সম্পূর্ণ করতে পারে (completeVendorProfile)। এই অবস্থায়
        // handleAuthUser চালালে প্রোফাইল না পেয়ে সাইন-আউট করে দেবে,
        // তাই finally-তে re-handle বন্ধ রাখা হয়।
        profileWritten = false;
        return { uid, email: profile.email, profileWritten: false, error };
      }
      sendEmailVerification(credential.user).catch(() => {});
      await signOut(auth);
      return { uid, email: profile.email, profileWritten: true };
    } finally {
      authOperationDepth -= 1;
      suppressAuthNotice = false;
      if (profileWritten && auth.currentUser) {
        const generation = ++authGeneration;
        handleAuthUser(auth.currentUser, generation).catch(() => {});
      }
    }
  },

  // registerVendorAccount-এ প্রোফাইল লেখা ব্যর্থ হলে (যেমন published rules
  // এখনো ফ্রি নিবন্ধন সমর্থন করে না) একই সাইন-ইন করা অ্যাকাউন্টে পেমেন্ট
  // তথ্যসহ প্রোফাইল সম্পূর্ণ করা হয়।
  async completeVendorProfile(uid, profileData) {
    const shopPath = `?vendor=${uid}`;
    const profile = {
      ...clean(profileData),
      uid,
      email: String(profileData.email || '').toLowerCase(),
      role: 'vendor',
      status: 'pending',
      shopPath,
      qrCode: shopPath,
      updatedAt: serverTimestamp(),
    };
    const batch = writeBatch(db);
    batch.set(doc(db, 'users', uid), profile, { merge: true });
    batch.set(doc(db, 'publicShops', uid), {
      vendorId: uid,
      storeName: String(profileData.storeName || '').slice(0, 50),
      status: 'pending',
      shopPath,
      shopAddress: String(profileData.address || '').slice(0, 200),
      updatedAt: serverTimestamp(),
    }, { merge: true });
    await batch.commit();
    if (auth.currentUser && auth.currentUser.uid === uid) {
      sendEmailVerification(auth.currentUser).catch(() => {});
      await signOut(auth);
    }
    return { uid, profileWritten: true };
  },

  // ড্যাশবোর্ড থেকে TrxID জমা: নিজের users ডকে পেমেন্ট তথ্য বসে।
  // published rules-এ payment ফিল্ড আগে থেকে না থাকলে vendor নিজে একবার
  // বসাতে পারেন; থাকলে বদলাতে পারেন না (অ্যাডমিন ছাড়া)।
  async submitVendorPayment(uid, payment) {
    await updateDoc(doc(db, 'users', uid), {
      paymentMethod: payment.paymentMethod,
      paymentNumber: payment.paymentNumber,
      registrationFee: 2000,
      trxId: String(payment.trxId || '').slice(0, 20),
      feePaid: 2000,
      feeStatus: 'manual_verification_required',
      paymentStatus: 'submitted',
      paymentSubmittedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  },

  // দোকানদারের নিজের ক্যাটাগরি তালিকা (users ডকে থাকে; পণ্য একই সঙ্গে
  // মূল ক্যাটাগরিতেও (categoryId) থাকে — দ্বৈত ফাইলিং UI করে।
  async updateVendorShopCategories(uid, categories) {
    const list = [...new Set((categories || []).map((c) => String(c || '').trim().slice(0, 40)).filter(Boolean))].slice(0, 100);
    await updateDoc(doc(db, 'users', uid), {
      shopCategories: list,
      updatedAt: serverTimestamp(),
    });
    return list;
  },

  // মার্কেট ডিরেক্টরির জন্য সব নিবন্ধিত দোকানের প্রকাশ্য তথ্য।
  async listPublicShops() {
    const snap = await getDocs(collection(db, 'publicShops'));
    return snap.docs.map(docData);
  },

  /* ---------- হোমপেজ ক্যামেরা সার্চ (Google Cloud Vision) ----------
     VISION_API_KEY খালি থাকলে configured:false ফেরত আসে এবং UI সৎভাবে
     "সেটআপ বাকি" দেখায় — কোনো নকল ফলাফল তৈরি হয় না। */
  async visionSearch(imageBase64) {
    if (!VISION_API_KEY) return { configured: false, labels: [] };
    const response = await fetch(`https://vision.googleapis.com/v1/images:annotate?key=${VISION_API_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requests: [{
          image: { content: imageBase64 },
          features: [
            { type: 'LABEL_DETECTION', maxResults: 12 },
            { type: 'WEB_DETECTION', maxResults: 8 },
          ],
        }],
      }),
    });
    if (!response.ok) throw new Error('vision-http-' + response.status);
    const data = await response.json();
    const result = (data.responses && data.responses[0]) || {};
    const labels = [];
    (result.labelAnnotations || []).forEach((a) => {
      if (a.description) labels.push({ text: a.description, score: a.score || 0 });
    });
    const web = result.webDetection || {};
    (web.webEntities || []).forEach((e) => {
      if (e.description) labels.push({ text: e.description, score: e.score || 0 });
    });
    (web.bestGuessLabels || []).forEach((b) => {
      if (b.label) labels.push({ text: b.label, score: 0.9 });
    });
    return { configured: true, labels };
  },

  async deleteUserProfile(id) {
    const batch = writeBatch(db);
    batch.delete(doc(db, 'users', id));
    batch.delete(doc(db, 'publicShops', id));
    await batch.commit();
  },

  // Phase 1 stock safety: order creation, stock decrement (oversell guard)
  // and coupon usage increment happen in ONE Firestore transaction.
  // Requires the updated firestore.rules (stock-only customer update tied
  // to the order being created via getAfter). The UI falls back to plain
  // createOrders only on permission-denied with no coupon, so ordering
  // keeps working before Chief publishes the new rules.
  async createOrdersTransactional(orderDocs, couponCode = '') {
    const refs = orderDocs.map(() => doc(collection(db, 'orders')));
    const qtyByProduct = new Map();
    orderDocs.forEach((order, index) => {
      for (const item of order.items || []) {
        const prev = qtyByProduct.get(item.id) || { qty: 0, orderRef: refs[index], name: item.name };
        prev.qty += Math.max(1, Math.floor(Number(item.qty) || 1));
        qtyByProduct.set(item.id, prev);
      }
    });
    const originalSubtotal = orderDocs.reduce(
      (sum, o) => sum + (Number(o.originalSubtotal ?? o.subtotal) || 0), 0);
    await runTransaction(db, async (tx) => {
      let couponRef = null;
      let coupon = null;
      if (couponCode) {
        couponRef = doc(db, 'coupons', String(couponCode).toUpperCase());
        const couponSnap = await tx.get(couponRef);
        coupon = couponSnap.exists() ? couponSnap.data() : null;
        const problem = couponProblem(coupon, originalSubtotal);
        if (problem) {
          const error = new Error(problem);
          error.code = 'pocket-bazar/coupon-invalid';
          throw error;
        }
      }
      const productSnaps = new Map();
      for (const [productId, info] of qtyByProduct) {
        const snap = await tx.get(doc(db, 'products', productId));
        if (!snap.exists() || snap.data().status !== 'active'
          || (Number(snap.data().stock) || 0) < info.qty) {
          const error = new Error(`পর্যাপ্ত স্টক নেই: ${info.name || productId}`);
          error.code = 'pocket-bazar/insufficient-stock';
          throw error;
        }
        productSnaps.set(productId, snap);
      }
      for (const [productId, info] of qtyByProduct) {
        const current = Number(productSnaps.get(productId).data().stock) || 0;
        tx.update(doc(db, 'products', productId), {
          stock: current - info.qty,
          lastOrderId: info.orderRef.id,
          updatedAt: serverTimestamp(),
        });
      }
      if (couponRef) {
        tx.update(couponRef, {
          usedCount: (Number(coupon.usedCount) || 0) + 1,
          updatedAt: serverTimestamp(),
        });
      }
      orderDocs.forEach((order, index) => {
        tx.set(refs[index], {
          ...clean(order),
          status: 'pending',
          statusLabel: ORDER_LABELS.pending,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      });
    });
    return refs.map((ref) => ref.id);
  },

  async createOrders(orderDocs) {
    const batch = writeBatch(db);
    const refs = orderDocs.map(() => doc(collection(db, 'orders')));
    orderDocs.forEach((order, index) => {
      batch.set(refs[index], {
        ...clean(order),
        status: 'pending',
        statusLabel: ORDER_LABELS.pending,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    });
    await batch.commit();
    return refs.map((ref) => ref.id);
  },

  async updateOrder(id, statusLabel) {
    await updateDoc(doc(db, 'orders', id), {
      status: ORDER_CODES[statusLabel] || statusLabel,
      statusLabel,
      updatedAt: serverTimestamp(),
    });
  },

  async addAudit(entry) {
    const user = auth.currentUser;
    if (!user) return;
    await addDoc(collection(db, 'auditLogs'), {
      actorUid: user.uid,
      actor: String(entry.actor || user.email || '').slice(0, 80),
      action: String(entry.action || '').slice(0, 80),
      detail: String(entry.detail || '').slice(0, 200),
      at: new Date().toLocaleString('bn-BD'),
      createdAt: serverTimestamp(),
    });
  },
};

window.PBFirebase = api;
window.__pbFirebaseResolve?.(api);
publish();
