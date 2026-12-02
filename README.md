# Laboratoriya jihozlarini band qilish

Variant 21 uchun JavaScript va HTML asosidagi demo tizim.

## Ishga tushirish

Node.js o‘rnatilgan bo‘lishi kerak:

1. `npm install`
2. `npm start`
3. Brauzerda `http://localhost:3000` manzilini oching.

Ilovani VS Code Live Server, `file://` yoki boshqa statik hosting orqali ochmang: ular `/api/...` endpointlarini bajarmaydi va Google kirishi hamda ro‘yxatdan o‘tish 404 qaytaradi. Brauzer manzili Node.js serverining manzili (`http://localhost:3000`) bo‘lishi kerak.

Ilova foydalanuvchilarni `data/users.json` faylida saqlaydi. Parollar ochiq matnda emas, bcrypt bilan 12 raundda xeshlangan holda yoziladi. Ushbu fayl Git tomonidan e’tiborsiz qoldiriladi.

## Hisob va rollar

- Ro‘yxatdan o‘tish email, ism va kamida 12 belgili parolni talab qiladi. Yangi hisobga faqat **Talaba** roli beriladi.
- Laborant va kafedra mudiri hisoblari server ishga tushishida environment o‘zgaruvchilari bilan yaratiladi. Masalan, PowerShell oynasida kerakli o‘zgaruvchilarni berib serverni ishga tushiring:

```text
$env:LABORANT_EMAIL = "lab@example.com"
$env:LABORANT_NAME = "Laborant"
$env:LABORANT_PASSWORD = "<xavfsiz-parol>"
$env:CHAIR_EMAIL = "chair@example.com"
$env:CHAIR_NAME = "Kafedra mudiri"
$env:CHAIR_PASSWORD = "<xavfsiz-parol>"
npm start
```

Har bir rol uchun email va kamida 12 belgili parolni ko‘rsating. Parol UTF-8 da 72 baytdan oshmasin. Mavjud hisobning paroli yoki roli environment o‘zgaruvchilari bilan avtomatik almashtirilmaydi.

## Google orqali kirish

Google Cloud Console’da OAuth 2.0 **Web application** mijozini yarating va authorized redirect URI sifatida ilovaning to‘liq HTTPS manzilini, masalan `https://example.com/api/auth/google/callback`, ro‘yxatdan o‘tkazing. Mahalliy sinov uchun `http://localhost:3000/api/auth/google/callback` mumkin. Serverga quyidagi environment o‘zgaruvchilarini bering:

```text
GOOGLE_CLIENT_ID=<OAuth client ID>
GOOGLE_CLIENT_SECRET=<OAuth client secret>
GOOGLE_REDIRECT_URI=https://example.com/api/auth/google/callback
```

Google OAuth oqimi Authorization Code + PKCE (S256), bir martalik `state` va `nonce` ishlatadi. Server ID token imzosi, audience, issuer va amal qilish muddatini Google kutubxonasi bilan, `nonce` hamda tasdiqlangan email’ni esa alohida tekshiradi. Google’dan ilk bor kirgan foydalanuvchiga Talaba roli beriladi. Mavjud Talaba hisobiga faqat tasdiqlangan Google email’i orqali bog‘lanadi; xodim hisoblari avtomatik bog‘lanmaydi. OAuth holati va login cookie’lari server xotirasida saqlanadi, shu sababli ko‘p nusxali deploy uchun umumiy saqlash qatlamini sozlash kerak.

Sessiya cookie’si `HttpOnly`, `SameSite=Lax`, `Path=/` va 12 soatlik `Max-Age`/`Expires` bilan beriladi; server ham sessiyani shu muddatda tugatadi. Muvaffaqiyatli kirish yangi tasodifiy sessiya ID’sini beradi va shu brauzerdagi oldingi ID’ni bekor qiladi. Chiqishda server sessiyani bekor qiladi va cookie’ni darhol o‘chiradi. `Secure` atributi `NODE_ENV=production` bo‘lganda qo‘shiladi; ishlab chiqarishda HTTPS reverse proxy ortida ishlating. Mahalliy HTTP sinovida `Secure` ataylab qo‘yilmaydi.

## Hisob xavfsizligi

- Noto‘g‘ri kirish urinishlari IP manzil bo‘yicha 10 ta, email hisobi bo‘yicha 5 ta urinishdan keyin 15 daqiqaga cheklanadi.
- Kirish urinishlari, ruxsat rad etishlari, sertifikat berish va bandlash amallari `data/audit.jsonl` fayliga vaqt belgisi, actor ID/roli va natija bilan yoziladi. Parol, token va so‘rov tanasi audit jurnaliga yozilmaydi; fayl Git tomonidan e’tiborsiz qoldiriladi.
- Foydalanuvchi tizimdagi **Xavfsizlik** bo‘limidan TOTP ikki bosqichli tasdiqlashni yoqishi mumkin. Sozlash uchun joriy parol va authenticator ilovasi kerak; TOTP kaliti foydalanuvchi faylida AES-256-GCM bilan shifrlanadi. TOTP yoqilgan bo‘lsa, u Google orqali kirishda ham talab qilinadi.
- TOTP ishlatadigan hisoblar uchun doimiy, maxfiy 32-baytli `TOTP_ENCRYPTION_KEY` yarating va saqlang. Bir martalik PowerShell key yaratish:

```powershell
$key = New-Object byte[] 32
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($key)
[Convert]::ToBase64String($key)
```

Natijani base64 qiymati sifatida secret manager’da saqlab, server muhitiga `TOTP_ENCRYPTION_KEY` nomi bilan kiriting. Serverda TOTP yoqilgan foydalanuvchilar bo‘lsa, ushbu kalitni yo‘qotish yoki almashtirish ularning authenticator kalitlarini ochib bo‘lmaydigan qiladi.

- Parolni tiklash havolasi email orqali yuboriladi; token bir martalik, xeshlangan holda saqlanadi va 30 daqiqada tugaydi. Yakunlangan tiklash barcha faol sessiyalarni bekor qiladi. Xizmat uchun SMTP va ommaviy ilova manzilini sozlang:

```text
APP_BASE_URL=https://example.com
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=<SMTP foydalanuvchisi>
SMTP_PASSWORD=<SMTP paroli>
SMTP_FROM="Laboratoriya tizimi <no-reply@example.com>"
```

Mahalliy sinovda `APP_BASE_URL=http://localhost:3000` ishlatish mumkin. SMTP o‘rnatilmasa, tiklash so‘rovi bajarilmaydi va server xatolikni qayd etadi. SMTP maxfiy qiymatlarini repozitoriyga qo‘shmang.

Foydalanuvchilar `data/users.json`, bandlashlar esa `data/bookings.json` faylida server tomonidan saqlanadi. Sertifikat hisob egasining serverdagi foydalanuvchi yozuviga bog‘langan. Brauzer `localStorage`-i ruxsat yoki bandlash holatining manbai hisoblanmaydi.

## Xavfsizlik testlari

`npm test` T1–T12 integratsion tekshiruvlarini ishga tushiradi. Testlar vaqtinchalik ma’lumotlar katalogidan foydalanadi va ishlab turgan `data` fayllarini o‘zgartirmaydi. T12 soxta rol, talaba IDsi va sertifikat maydonlarini yuborib, Variant 21 ABAC bandlash qoidasini chetlab o‘tishga urinadi; server buni rad etishi va audit jurnaliga yozishi kerak.

## ABAC qoidasi

Talaba jihozni band qila olishi uchun uning hisob identifikatoriga biriktirilgan xavfsizlik instruktajidan o‘tish sertifikati:

- mavjud;
- `completed = true`;
- amal qilish muddati bugungi sanadan keyin bo‘lishi kerak.

Sertifikat muddati tugaganda ruxsat avtomatik o‘chadi. Talaba sertifikatni o‘zi chiqara yoki yangilay olmaydi: faqat Laborant instruktaj amalda o‘tilganini tekshirib, talaba hisobiga bog‘langan server yozuvini yaratadi yoki yangilaydi. Amal qilish muddati server tomonidan bir yilga belgilanadi; tasdiqlovchi laborant va instruktaj vaqti yozuvda saqlanadi. Bandlash endpointi sertifikatni har safar serverda tekshiradi.

## Rollarga ko‘ra imkoniyatlar

| Endpoint | Talaba | Laborant | Kafedra mudiri |
|---|---|---|---|
| `GET /api/bookings` | Faqat o‘ziniki | Barchasi | Barchasi |
| `POST /api/bookings` | Yaratish (faol sertifikat bilan) | — | — |
| `PATCH /api/bookings/{id}` | — | Kutilayotganini tasdiqlash/rad etish | — |
| `DELETE /api/bookings/{id}` | Faqat o‘ziniki, rad etilmagan | — | — |
| `GET /api/certificates/me` | Faqat o‘ziniki | — | — |
| `GET /api/students` | — | Talabalar va sertifikat holati | — |
| `POST /api/students/{id}/instruction-certificate` | — | Mavjud talaba uchun instruktajni qayd etish | — |
| `GET /api/reports/bookings` | — | — | Ruxsat |
| `POST /api/auth/totp/*` | O‘z hisobi | O‘z hisobi | O‘z hisobi |

Bu qoidalar serverdagi ruxsatlar matritsasida qo‘llanadi; UI’dagi yashirishlar faqat qulaylik uchun. Sertifikat berish endpointi rol bilan birga maqsadli hisobning `student` ekanini ham tekshiradi; muddati yoki egasi mijozdan olinmaydi. Bandlash yaratishda egasi sessiyadan olinadi, jihoz/sana/vaqt, faol sertifikat va to‘qnashuv serverda tekshiriladi. Bandlashni o‘chirishda server egasini tekshiradi; boshqa foydalanuvchining bandlash ID’si bilan murojaat qilish `404` qaytaradi. Himoyalangan endpointlarda sessiya va rol tekshiriladi; ommaviy login/ro‘yxatdan o‘tish/tiklash endpointlari o‘zlarining credential yoki token tekshiruvlaridan foydalanadi.
