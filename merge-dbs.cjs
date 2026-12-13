const sqlite3 = require('sqlite3');
const { open } = require('sqlite');
const path = require('path');

async function merge() {
  const mainDbPath = path.resolve(__dirname, 'data', 'app.sqlite');
  const sourceDbPath = path.resolve(__dirname, 'src', 'data', 'app.sqlite');

  console.log(`Основная БД: ${mainDbPath}`);
  console.log(`Донорская БД: ${sourceDbPath}`);

  const db = await open({ filename: mainDbPath, driver: sqlite3.Database });

  try {
    await db.exec(`ATTACH DATABASE '${sourceDbPath}' AS source`);
    console.log('✅ БД прикреплена\n');
  } catch (e) {
    console.error('❌ Ошибка прикрепления донорской БД:', e.message);
    return;
  }

  const tables = [
    'users', 'appointments', 'queue', 'schedule_hashes', 
    'reminders_sent', 'anonymous_questions', 'schedule_reports', 'window_settings'
  ];

  for (const table of tables) {
    console.log(`⏳ Слияние таблицы ${table}...`);
    
    // Получаем список колонок в обеих таблицах
    const mainColsInfo = await db.all(`PRAGMA main.table_info(${table})`);
    const sourceColsInfo = await db.all(`PRAGMA source.table_info(${table})`);
    
    if (mainColsInfo.length === 0) {
      console.log(`  ⚠️ Таблицы ${table} нет в основной БД, пропускаем.`);
      continue;
    }
    if (sourceColsInfo.length === 0) {
      console.log(`  ⚠️ Таблицы ${table} нет в донорской БД, пропускаем.`);
      continue;
    }
    
    const mainCols = mainColsInfo.map(c => c.name);
    const sourceCols = sourceColsInfo.map(c => c.name);
    
    // Находим общие колонки
    const commonCols = mainCols.filter(c => sourceCols.includes(c));
    
    if (commonCols.length === 0) {
      console.log(`  ⚠️ Нет общих колонок для ${table}, пропускаем.`);
      continue;
    }

    const colsString = commonCols.join(', ');

    if (table === 'users') {
      // 1. Добавляем новых пользователей
      await db.exec(`
        INSERT OR IGNORE INTO main.users (${colsString})
        SELECT ${colsString} FROM source.users;
      `);
      
      // 2. Обновляем данные у существующих (только если в донорской были авторизованы)
      const updateFields = ['login', 'full_name', 'group_name', 'dekant_authorized', 'faculty_id', 'course', 'mrs_login', 'mrs_password']
        .filter(f => commonCols.includes(f));
        
      if (updateFields.length > 0) {
        const updateSet = updateFields.map(f => {
          if (f === 'dekant_authorized') {
            return `dekant_authorized = MAX(main.users.dekant_authorized, COALESCE((SELECT dekant_authorized FROM source.users WHERE source.users.user_id = main.users.user_id), 0))`;
          } else {
            return `${f} = COALESCE((SELECT ${f} FROM source.users WHERE source.users.user_id = main.users.user_id AND source.users.dekant_authorized = 1), main.users.${f})`;
          }
        }).join(', ');
        
        await db.exec(`
          UPDATE main.users
          SET ${updateSet}
          WHERE EXISTS (SELECT 1 FROM source.users WHERE source.users.user_id = main.users.user_id);
        `);
      }
    } else {
      // Для остальных таблиц просто копируем общие колонки
      await db.exec(`INSERT OR IGNORE INTO main.${table} (${colsString}) SELECT ${colsString} FROM source.${table}`);
    }
  }

  // Слияние counters
  console.log('⏳ Слияние таблицы counters...');
  try {
    const mainCountersCols = (await db.all(`PRAGMA main.table_info(counters)`)).map(c => c.name);
    const sourceCountersCols = (await db.all(`PRAGMA source.table_info(counters)`)).map(c => c.name);
    const commonCountersCols = mainCountersCols.filter(c => sourceCountersCols.includes(c));
    
    if (commonCountersCols.length > 0) {
      const colsString = commonCountersCols.join(', ');
      await db.exec(`INSERT OR IGNORE INTO main.counters (${colsString}) SELECT ${colsString} FROM source.counters`);
      
      if (commonCountersCols.includes('value') && commonCountersCols.includes('name')) {
        await db.exec(`
          UPDATE main.counters
          SET value = MAX(value, (SELECT value FROM source.counters WHERE source.counters.name = main.counters.name))
          WHERE name IN (SELECT name FROM source.counters);
        `);
      }
    }
  } catch (e) {
    console.log('⚠️ Ошибка слияния counters:', e.message);
  }

  await db.exec(`DETACH DATABASE source`);
  console.log('\n✅ Слияние успешно завершено!');
  await db.close();
}

merge().catch(console.error);
