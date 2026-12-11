// Pocket Bazar Firebase web configuration.
// এই মানগুলো ওয়েব অ্যাপ শনাক্ত করে; প্রকৃত নিরাপত্তা Firebase Authentication
// এবং firestore.rules দিয়ে নিয়ন্ত্রিত হয়। এখানে কোনো পাসওয়ার্ড বা
// service-account private key রাখবেন না।
export const firebaseConfig = {
  apiKey: 'AIzaSyAEI05BeYKJHpEfcPToXa7y50BLcCrycy8',
  authDomain: 'pocket-bazaar4472.firebaseapp.com',
  projectId: 'pocket-bazaar4472',
  storageBucket: 'pocket-bazaar4472.firebasestorage.app',
  messagingSenderId: '123864364309',
  appId: '1:123864364309:web:41aff736498cd57a61a51c',
  measurementId: 'G-CR57QPC9DY',
};

// অ্যাডমিন ইমেইল বদলাতে হলে এই মান এবং firestore.rules-এর ADMIN_EMAIL
// দুটোই একই নতুন ইমেইল দিয়ে বদলাতে হবে, তারপর rules আবার Publish করতে হবে।
export const ADMIN_EMAIL = 'ronysinaw@gmail.com';

// ভবিষ্যতে native Android অ্যাপ হলে Play Store/APK ডাউনলোড লিংক এখানে বসান।
// খালি থাকলে ওয়েবসাইট PWA ইনস্টল (Install app / Add to Home screen) দেখাবে।
export const APP_DOWNLOAD_URL = '';
