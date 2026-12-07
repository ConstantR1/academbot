// src/services/appointments.js
import { getAppointments, getDb } from '../database.js';

function isHoliday(dateStr) {
  const holidays = [
    '01.01.2026', '02.01.2026', '03.01.2026', '04.01.2026', '05.01.2026', '06.01.2026', '07.01.2026', '08.01.2026',
    '23.02.2026', '08.03.2026', '01.05.2026', '02.05.2026', '09.05.2026', '12.06.2026', '04.11.2026',
  ];
  return holidays.includes(dateStr);
}

// Проверка, попадает ли время в обед
function isLunchBreak(timeStr) {
  if (timeStr >= '9:55' && timeStr < '11:00') return true;
  if (timeStr >= '11:55' && timeStr < '13:00') return true;
  return false;
}

export function getWorkingDays() {
  const days = [];
  const today = new Date();
  for (let i = 0; i < 14; i++) {
    const date = new Date(today);
    date.setDate(today.getDate() + i);
    const dayOfWeek = date.getDay();
    if (dayOfWeek !== 0 && dayOfWeek !== 6) {
      const day = date.getDate().toString().padStart(2, '0');
      const month = (date.getMonth() + 1).toString().padStart(2, '0');
      const year = date.getFullYear();
      const dateStr = `${day}.${month}.${year}`;
      if (!isHoliday(dateStr)) days.push(dateStr);
    }
  }
  return days;
}

export function getTimeSlots() {
  const slots = [];
  for (let hour = 8; hour <= 16; hour++) {
    for (let minute = 0; minute < 60; minute += 15) {
      if (hour === 8 && minute < 30) continue;
      const time = `${hour.toString().padStart(2, '0')}:${minute.toString().padStart(2, '0')}`;
      slots.push(time);
    }
  }
  return slots;
}

export async function getFreeTimeSlots(date) {
  const allSlots = getTimeSlots();
  const appointments = await getAppointments();
  const bookedTimes = appointments
    .filter(a => a.date === date)
    .map(a => a.time);
  
  const now = new Date();
  const todayStr = now.toLocaleDateString('ru-RU');
  const currentTimeStr = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`;

  return allSlots.filter(slot => {
    if (bookedTimes.includes(slot)) return false;
    if (isLunchBreak(slot)) return false; // Убираем обеды
    if (date === todayStr && slot <= currentTimeStr) return false; // Убираем прошедшее
    return true;
  });
}

export async function getTimeKeyboard(date) {
  const freeSlots = await getFreeTimeSlots(date);
  if (freeSlots.length === 0) {
    return { type: 'inline_keyboard', payload: { buttons: [] } };
  }
  const rows = [];
  for (let i = 0; i < freeSlots.length; i += 3) {
    const row = freeSlots.slice(i, i + 3).map(time => ({
      type: 'callback',
      text: time,
      payload: JSON.stringify({ action: 'select_time', time })
    }));
    rows.push(row);
  }
  rows.push([{ type: 'callback', text: '🔙 Назад к датам', payload: JSON.stringify({ action: 'dean_office' }) }]);
  rows.push([{ type: 'callback', text: '❌ Отмена', payload: JSON.stringify({ action: 'cancel_booking' }) }]);
  return {
    type: 'inline_keyboard',
    payload: { buttons: rows }
  };
}

export function getDatesKeyboard() {
  const dates = getWorkingDays();
  const rows = [];
  for (let i = 0; i < dates.length; i += 3) {
    const row = dates.slice(i, i + 3).map(date => ({
      type: 'callback',
      text: date,
      payload: JSON.stringify({ action: 'select_date', date })
    }));
    rows.push(row);
  }
  rows.push([{ type: 'callback', text: '❌ Отмена', payload: JSON.stringify({ action: 'cancel_booking' }) }]);
  return rows;
}

// ВОЗВРАЩАЕМ ЭТУ ФУНКЦИЮ, ЧТОБЫ БОТ НЕ ПАДАЛ
export async function getUpcomingAppointments(hours = 3) {
  const db = getDb();
  const now = new Date();
  const limitDate = new Date(now.getTime() + hours * 60 * 60 * 1000);
  const rows = await db.all('SELECT * FROM appointments ORDER BY date, time');
  
  return rows.filter(a => {
    const [day, month, year] = a.date.split('.');
    const appDate = new Date(year, month - 1, day);
    if (appDate < now) return false;
    if (appDate.toDateString() === now.toDateString()) {
      const [hour, minute] = a.time.split(':');
      const appTime = new Date(now);
      appTime.setHours(parseInt(hour), parseInt(minute), 0);
      if (appTime < now) return false;
      if (appTime > limitDate) return false;
    } else if (appDate > limitDate) return false;
    return true;
  });
}