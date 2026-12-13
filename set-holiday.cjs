// set-holiday.js
const fs = require('fs');
const path = require('path');

const newEmoji = process.argv[2];

if (!newEmoji) {
  console.log('❌ Ошибка: Укажи эмодзи, на который нужно заменить.');
  console.log('👉 Пример: node set-holiday.js 🎄');
  process.exit(1);
}

// Список "праздничных" эмодзи, которые мы ищем и заменяем
const oldEmojis = ['🎃', '📅', '📌', '🎄', '❄️', '🎅', '🎁', '☘️', '🌸', '☀️', '🍂'];

let changedFiles = 0;
let totalReplacements = 0;

// Функция для рекурсивного обхода папок
function walkDir(dir, callback) {
  if (!fs.existsSync(dir)) return;
  
  fs.readdirSync(dir).forEach(f => {
    const dirPath = path.join(dir, f);
    const stat = fs.statSync(dirPath);
    
    if (stat.isDirectory() && f !== 'node_modules' && f !== '.git') {
      walkDir(dirPath, callback);
    } else if (f.endsWith('.js')) {
      callback(dirPath);
    }
  });
}

function processFile(filePath) {
  let content = fs.readFileSync(filePath, 'utf8');
  let original = content;
  let fileReplacements = 0;

  oldEmojis.forEach(old => {
    // Ищем эмодзи глобально
    const regex = new RegExp(old, 'g');
    const matches = content.match(regex);
    if (matches) {
      fileReplacements += matches.length;
      content = content.replace(regex, newEmoji);
    }
  });

  if (content !== original) {
    fs.writeFileSync(filePath, content, 'utf8');
    console.log(`✅ Обновлён: ${filePath} (заменено: ${fileReplacements})`);
    changedFiles++;
    totalReplacements += fileReplacements;
  }
}

console.log(`⏳ Ищем и меняем на ${newEmoji} ...\n`);

// Ищем в папке src и web
walkDir(path.join(__dirname, 'src'), processFile);
walkDir(path.join(__dirname, 'web'), processFile);

if (changedFiles > 0) {
  console.log(`\n🎉 Успех! Заменено ${totalReplacements} смайликов в ${changedFiles} файлах.`);
  console.log(`🚀 Не забудь перезапустить бота: pm2 restart max-bot`);
} else {
  console.log(`\n⚠️ Ничего не найдено. Возможно, смайлики уже заменены.`);
}