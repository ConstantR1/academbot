// src/config.js
import dotenv from 'dotenv';
dotenv.config();

export const config = {
  token: process.env.BOT_TOKEN,
  adminPassword: process.env.ADMIN_PASSWORD || 'admin123',
  deanChatId: process.env.DEAN_CHAT_ID,
  adminUserId: parseInt(process.env.ADMIN_USER_ID || '215496383'),
  curatorPassword: process.env.CURATOR_PASSWORD || 'curator123',
  webDeanPassword: process.env.WEB_DEAN_PASSWORD || 'deanweb2025',
  mrsUrl: process.env.MRS_URL || 'https://mrs.kgsxa.ru',
  apiBaseUrl: 'https://botapi.max.ru',
  groupsPerPage: 9,
  teachersPerPage: 9,
  studentsPerPage: 10,
  holidays: [
    '01.01.2026', '02.01.2026', '03.01.2026', '04.01.2026', '05.01.2026', '06.01.2026', '07.01.2026', '08.01.2026',
    '23.02.2026', '08.03.2026', '01.05.2026', '02.05.2026', '09.05.2026', '12.06.2026', '04.11.2026',
  ],
  dekanatApiUrl: process.env.DEKANAT_API_URL || 'https://api.dekanat.kgsxa.ru/api/Account/SignInMaxToken',
  maxToken: process.env.MAX_TOKEN || process.env.DEKANAT_BOT_TOKEN || '',  // используем MAX_TOKEN
  dekanatBotToken: process.env.DEKANAT_BOT_TOKEN || process.env.MAX_TOKEN || '', // для совместимости
};