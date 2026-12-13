// src/services/dekanatApi.js
import { config } from '../config.js';

export async function signInMaxToken(userId, login, password, userName) {
  const token = config.maxToken || config.dekanatBotToken || '';
  const url = 'https://api.dekanat.kgsxa.ru/api/Account/SignInMaxToken';
  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'MaxToken': token,
    'MaxUserId': String(userId),
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
  };
  const body = {
    'Логин': login,
    'Пароль': password,
    'MaxUserName': userName || 'Пользователь'
  };

  console.log('\n🔍 === ЗАПРОС К API ДЕКАНАТА (SignInMaxToken) ===');
  console.log('📡 URL:', url);
  console.log('📋 Заголовки:', JSON.stringify(headers, null, 2));
  console.log('📦 Тело запроса:', JSON.stringify(body, null, 2));

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: headers,
      body: JSON.stringify(body)
    });

    const responseText = await response.text();
    console.log('📬 Статус ответа:', response.status);
    console.log('📄 Сырой ответ (текст):', responseText);

    let data;
    try {
      data = JSON.parse(responseText);
      console.log('📊 Распарсенный ответ:', JSON.stringify(data, null, 2));
    } catch (e) {
      console.warn('⚠️ Ответ не является JSON:', responseText);
      data = {};
    }

    if (data['Номер ошибки'] || !response.ok) {
      const errorMsg = data['Описание статусного кода'] || data.message || 'Неизвестная ошибка';
      console.log('❌ Ошибка авторизации:', errorMsg);
      return { success: false, error: errorMsg };
    }

    console.log('✅ АВТОРИЗАЦИЯ УСПЕШНА!');
    // Пытаемся извлечь studentId, если его нет – вернём undefined
    const studentId = data.id || data.userId || data.studentId || data['ID студента'];
    return {
      success: true,
      data: {
        studentId,
        raw: data
      }
    };

  } catch (e) {
    console.error('❌ Исключение при запросе:', e.message);
    return { success: false, error: 'Ошибка соединения: ' + e.message };
  }
}

export async function getMaxBotData(studentId, maxToken) {
  const token = maxToken || config.maxToken || config.dekanatBotToken || '';
  const url = 'https://api.dekanat.kgsxa.ru/api/MaxBot/GetMaxBotData';
  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'MaxToken': token,
    'MaxUserId': String(studentId),
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
  };

  console.log('\n🔍 === ЗАПРОС ДАННЫХ ПОЛЬЗОВАТЕЛЯ (GetMaxBotData) ===');
  console.log('📡 URL:', url);
  console.log('📋 Заголовки:', JSON.stringify(headers, null, 2));

  try {
    const response = await fetch(url, { method: 'GET', headers });
    const text = await response.text();
    console.log('📬 Статус ответа:', response.status);
    console.log('📄 Сырой ответ:', text);

    let data;
    try { data = JSON.parse(text); } catch (e) {
      console.warn('⚠️ Ответ не JSON:', text);
      return { success: false, error: 'Сервер вернул не JSON' };
    }

    console.log('📊 Распарсенный ответ:', JSON.stringify(data, null, 2));

    if (response.ok) {
      return { success: true, user: data };
    } else {
      return { success: false, error: data.message || 'Ошибка получения данных' };
    }
  } catch (e) {
    console.error('❌ Исключение:', e.message);
    return { success: false, error: 'Ошибка соединения: ' + e.message };
  }
}