# পকেট বাজার (Pocket Bazar) — Firebase + Vercel

Pocket Bazar এখন Firebase Authentication ও Cloud Firestore ব্যবহার করে।
ক্রেতা, বিক্রেতা, পণ্য, অর্ডার ও অডিট লগ সব ডিভাইসে একই Firestore
ডেটাবেস থেকে আসে। শুধু শপিং কার্ট ব্রাউজারের `localStorage`-এ থাকে।

## মূল বৈশিষ্ট্য

- **ক্রেতা অ্যাকাউন্ট:** ইমেইল ও পাসওয়ার্ড দিয়ে ফ্রি সাইন আপ ও লগইন; মোবাইল নম্বর প্রোফাইলে থাকে।
- **বিক্রেতা অ্যাকাউন্ট:** ইমেইল ও পাসওয়ার্ড দিয়ে নিবন্ধন, প্রথমে `pending`; অ্যাডমিন অনুমোদন দিলে ড্যাশবোর্ড খোলে।
- **অ্যাডমিন:** নির্ধারিত অ্যাডমিন ইমেইল `ronysinaw@gmail.com`; Firebase ইমেইল verification সম্পন্ন হলেই অ্যাডমিন অধিকার পাওয়া যায়। `admin: true` custom claim থাকলেও অ্যাডমিন হিসেবে গণ্য হবে।
- **পণ্য:** সক্রিয় পণ্য সবাই দেখতে পারে; অনুমোদিত বিক্রেতা নিজের পণ্য যোগ, দাম বদল ও বাতিল করতে পারে।
- **অর্ডার:** লগইন করা ক্রেতা অর্ডার করতে পারে। একাধিক দোকানের পণ্য থাকলে প্রতি দোকানের জন্য আলাদা order document তৈরি হয়।
- **কমিশন:** ৫% প্ল্যাটফর্ম কমিশন (বিক্রেতার নিট আয় ৯৫%)।
- **ডেলিভারি চার্জ:** ঢাকার ভেতরে ৳৮০ এবং ঢাকার বাইরে ৳১৬০।
- **বিক্রেতার নিজস্ব QR:** নিবন্ধনের সঙ্গে সঙ্গেই প্রতিটি বিক্রেতা আলাদা স্ক্যানযোগ্য QR পান। QR-এ দোকানের লিংক থাকে (`https://আপনার-ডোমেইন/?vendor=<uid>`)। ক্রেতা স্ক্যান করলে সরাসরি ওই দোকানের পেজ খোলে, শুধু ওই দোকানের সক্রিয় পণ্য দেখা যায়, এবং “অ্যাপ ডাউনলোড / ইনস্টল করুন” বাটন আসে। দোকানটি ব্রাউজারে মনে থাকে (`pb_referral_vendor`), তাই PWA ইনস্টলের পর খুললেও ওই দোকানই আসে। “সব দোকান দেখুন” চাপলে রেফারেল মুছে যায়। রেফারেল থাকা অবস্থায় অর্ডারে `referralVendorId` সংরক্ষিত হয়।
- **PWA অ্যাপ:** `manifest.webmanifest`, আইকন ও service worker (`sw.js`) আছে। Chrome-এ Install app / Add to Home screen দিয়ে ফোনে অ্যাপের মতো ইনস্টল করা যায়। Service worker শুধু app shell cache করে; Firebase Auth/Firestore অনুরোধ cache করে না।

## প্রজেক্ট কাঠামো

```text
pocket-bazar/
├── index.html
├── manifest.webmanifest
├── sw.js
├── icons/
│   ├── icon-192.png
│   └── icon-512.png
├── THIRD_PARTY_LICENSES.md
├── README.md
├── FIREBASE_SETUP_BN.md
├── firebase.json
├── firestore.rules
├── firestore.indexes.json
├── vercel.json
├── .gitignore
└── js/
    ├── firebase-config.js
    ├── firebase-app.js
    └── qrcode.js        (MIT, Kazuhiko Arase — THIRD_PARTY_LICENSES.md দেখুন)
```

আগের Vercel `api/admin-auth.js` ও `js/admin-config.js` পথ এই সংস্করণে
ব্যবহার হয় না; অ্যাডমিন লগইনের একমাত্র পথ Firebase Authentication।

## ডিপ্লয় করার ধাপ

1. `FIREBASE_SETUP_BN.md` অনুসরণ করে Firebase Console-এ Email/Password চালু করুন, Firestore production database তৈরি করুন এবং `firestore.rules` Publish করুন।
2. এই ফোল্ডারের **ভিতরের সব ফাইল ও ফোল্ডার** GitHub রিপোজিটরির root-এ আপলোড করুন।
3. Vercel-এ **Add New → Project** থেকে রিপোজিটরিটি Import করুন।
4. Framework Preset **Other** রাখুন; Build Command সাধারণত খালি রাখলেই চলবে।
5. **Deploy** করুন। কোনো `ADMIN_EMAIL`/`ADMIN_PASSWORD` Vercel environment variable লাগবে না।
6. Vercel-এর লাইভ ডোমেইন Firebase Console-এর **Authentication → Settings → Authorized domains**-এ যোগ করুন।
7. ওয়েবসাইটে অ্যাকাউন্ট → অ্যাডমিন পোর্টালে গিয়ে প্রথমবার অ্যাডমিন অ্যাকাউন্ট তৈরি করুন, ইমেইলের verification লিংকে ক্লিক করুন, তারপর লগইন করুন।

প্রথমবার অ্যাডমিন লগইন সফল হলে Firestore-এ কোনো পণ্য না থাকলে ৫টি
অফিশিয়াল নমুনা পণ্য স্বয়ংক্রিয়ভাবে তৈরি হবে।

## অ্যাডমিন ইমেইল বদলানো

`js/firebase-config.js`-এর `ADMIN_EMAIL` এবং `firestore.rules`-এর
`adminEmail()`—দুটোতেই একই নতুন ইমেইল বসাতে হবে। তারপর ওয়েবসাইট আবার
deploy এবং Firestore rules আবার Publish করতে হবে।

## সীমাবদ্ধতা

- বিক্রেতার ৳২,০০০ নিবন্ধন ফি বিকাশ পার্সোনাল `01915614130` অথবা নগদ পার্সোনাল `01328446610` নম্বরে Send Money করে দিতে হয়। নিবন্ধনের সময় বিক্রেতা মাধ্যম বেছে নিলে সেই নম্বরের Send Money নির্দেশনা দেখা যায়; `paymentMethod`, `paymentNumber`, `registrationFee` ও TrxID প্রোফাইলে সংরক্ষিত থাকে। অ্যাডমিনকে TrxID ম্যানুয়ালি যাচাই করতে হয়; ওয়েবসাইট নিজে পেমেন্ট নিশ্চিত করে না।
- বিক্রেতার QR আসল ও স্ক্যানযোগ্য, তবে তা লাইভ https ডোমেইন থেকে তৈরি করে ছাপাতে হবে। `file://` দিয়ে খুললে QR-এ শুধু `?vendor=<uid>` পথ থাকবে এবং সতর্কতা দেখা যাবে; সেটি ছাপাবেন না। QR পোস্টার ডাউনলোড, লিংক কপি ও শেয়ার বিক্রেতার ড্যাশবোর্ডের “আমার QR” এবং অ্যাডমিন প্যানেল থেকেও করা যায়।
- এখনো native Android অ্যাপ/Play Store লিংক নেই, তাই “অ্যাপ ডাউনলোড” বলতে PWA ইনস্টল বোঝায়। ভবিষ্যতে native অ্যাপ হলে `js/firebase-config.js`-এর `APP_DOWNLOAD_URL`-এ Play Store/APK লিংক বসালে ডাউনলোড বাটন সরাসরি সেখানে যাবে। তবে Play Store থেকে ইনস্টলের পরও যাতে ক্রেতা ওই বিক্রেতার দোকানেই ঢোকেন (deferred deep linking), তার জন্য native অ্যাপে Play Install Referrer বা সমতুল্য ব্যবস্থা আলাদাভাবে যোগ করতে হবে; বর্তমান QR ওয়েব/PWA-তে সরাসরি দোকান খোলে এবং রেফারেল ব্রাউজারে সংরক্ষিত থাকে।
- QR স্ক্যানের পর দোকানের নাম দেখানোর জন্য `publicShops/{uid}`-তে শুধু দোকানের নাম, অবস্থা ও `shopPath` থাকে; ফোন/ইমেইল/TrxID সেখানে থাকে না। দোকান `approved` হলেই তা সবার জন্য পড়া যায়।
- অর্ডারের সময় স্টক যাচাই হয়, কিন্তু নিরাপদভাবে স্টক কমানোর জন্য Cloud Function বা অন্য বিশ্বস্ত ব্যাকএন্ড দরকার। বর্তমান client-side সংস্করণ স্টক decrement করে না।
- অ্যাডমিন কোনো ব্যবহারকারীর Firestore প্রোফাইল মুছলে Firebase Authentication অ্যাকাউন্ট মুছে যায় না; প্রয়োজনে Firebase Console থেকে আলাদাভাবে মুছতে হবে।
- কাস্টমার কেয়ার চ্যাট এখনো স্থানীয় ডেমো উত্তর দেয়; এটি Firestore-এ সংরক্ষিত হয় না।
