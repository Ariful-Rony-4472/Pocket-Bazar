import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js';
import {
  getAuth,
  onAuthStateChanged,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  sendEmailVerification,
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
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';
import { firebaseConfig, ADMIN_EMAIL, APP_DOWNLOAD_URL } from './firebase-config.js';

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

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
let users = [];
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
  for (const product of [...publicProducts, ...Object.values(categoryProducts).flat(), ...extraProducts]) byId.set(product.id, product);
  return [...byId.values()].sort((a, b) =>
    String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

function publish() {
  window.PBApp?.applyData({
    products: mergedProducts(),
    vendors: users.filter((u) => u.role === 'vendor'),
    customers: users.filter((u) => u.role === 'customer'),
    orders,
    auditLogs,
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
  orders = [];
  auditLogs = [];
  session = null;
  profile = null;
  publish();
  if (!user) return;

  const admin = await isAdminUser(user);
  if (generation !== authGeneration) return;

  if (admin) {
    profile = { ...(await ensureAdminProfile(user)), id: user.uid };
    if (generation !== authGeneration) return;
    session = { role: 'admin', id: user.uid, email: user.email };
    roleUnsubscribers.push(
      listen(collection(db, 'users'), (snap) => {
        users = snap.docs.map(docData);
        publish();
      }, 'users'),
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
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  await setDoc(doc(db, 'users', user.uid), data);
  return { ...data, id: user.uid };
}

const api = {
  ADMIN_EMAIL,
  APP_DOWNLOAD_URL,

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

  async registerCustomer(email, password, profileData) {
    suppressAuthNotice = true;
    authOperationDepth += 1;
    try {
      const credential = await createUserWithEmailAndPassword(auth, email, password);
      const created = await createProfile(credential.user, {
        ...profileData,
        role: 'customer',
        status: 'active',
      });
      sendEmailVerification(credential.user).catch(() => {});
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

  async login(email, password, expectedRole) {
    suppressAuthNotice = true;
    authOperationDepth += 1;
    try {
      const credential = await signInWithEmailAndPassword(auth, email, password);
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

  async createProduct(product) {
    const ref = await addDoc(collection(db, 'products'), {
      ...clean(product),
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
    await updateDoc(doc(db, 'products', id), {
      ...clean(fields),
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

  async deleteUserProfile(id) {
    const batch = writeBatch(db);
    batch.delete(doc(db, 'users', id));
    batch.delete(doc(db, 'publicShops', id));
    await batch.commit();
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
