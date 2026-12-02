# Laboratoriya jihozlarini band qilish

Variant 21 uchun JavaScript va HTML asosidagi demo tizim.

## Ishga tushirish

Node.js o‘rnatilgan bo‘lishi kerak:

1. `npm install`
2. `npm start`
3. Brauzerda `http://localhost:3000` manzilini oching.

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

Kirish holati 12 soatlik, `HttpOnly` va `SameSite=Lax` cookie bilan saqlanadi. Ishlab chiqarish muhitida `NODE_ENV=production` sozlang va HTTPS reverse proxy ortida ishlating.

Bandlashlar va sertifikatlar avvalgi demo kabi brauzer `localStorage`-da saqlanadi; autentifikatsiya server tomonida, lekin ma’lumotlarni bir nechta foydalanuvchi o‘rtasida xavfsiz ulashish uchun ularni ham server API va ma’lumotlar bazasiga ko‘chirish kerak.

## ABAC qoidasi

Talaba jihozni band qila olishi uchun uning hisob identifikatoriga biriktirilgan xavfsizlik instruktajidan o‘tish sertifikati:

- mavjud;
- `completed = true`;
- amal qilish muddati bugungi sanadan keyin bo‘lishi kerak.

Sertifikat muddati tugaganda ruxsat avtomatik o‘chadi. Talaba sertifikat bo‘limida sertifikatni yangilashi mumkin.

## Rollarga ko‘ra imkoniyatlar

- **Talaba:** mavjud jihozlarni ko‘rish, bandlash so‘rovini yuborish va o‘z so‘rovlarini bekor qilish.
- **Laborant:** barcha so‘rovlarni ko‘rish, kutilayotgan so‘rovlarni tasdiqlash yoki rad etish.
- **Kafedra mudiri:** barcha bandlashlarni ko‘rish va umumiy statistik hisobotni yuritish.
