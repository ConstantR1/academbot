// src/handlers/states.js – полный файл с проверкой авторизации
import { config } from '../config.js';
import { sendMainMenu, sendDeanMenu, backToMainMenu } from './menu.js';
import { sendMessage, sendMessageWithKeyboard, deleteMessage, getChatId } from '../utils.js';
import { 
  updateUserData, 
  getUserData, 
  findUserByLogin, 
  getStudentsByGroup, 
  getDb,
  addAnonymousQuestion, // <-- ДОБАВЛЕНО
  answerQuestion        // <-- ДОБАВЛЕНО
} from '../database.js';
import { groups, faculties } from '../services/groups.js';
import { buildStudentsKeyboard } from '../keyboards/deanery.js';
import { userState, sendTemp, deanBroadcastTemp } from '../store.js';
import { signInMaxToken, getMaxBotData } from '../services/dekanatApi.js';

export function registerStates(bot) {
  bot.on('message_created', async (ctx) => {
    const chatId = getChatId(ctx);
    if (!chatId) return;
    const userId = ctx.update.message?.sender?.user_id;
    if (!userId) return;
    const text = ctx.message?.body?.text;
    if (!text) return;

    const state = userState.get(chatId);
    if (!state) return; // Если нет состояния, пропускаем

    // 🔥 Проверка авторизации для текстовых вводов
    const user = await getUserData(userId);
    if ((!user || !user.dekant_authorized) && !state.startsWith('awaiting_auth')) {
      await ctx.reply('❌ Для этого действия необходимо авторизоваться.\nПожалуйста, введите /auth');
      userState.delete(chatId);
      return;
    }

    // ==========================================
    // Анонимный вопрос
    // ==========================================
    if (state === 'awaiting_anonymous_question') {
      if (!userData || !userData.group) {
        await ctx.reply('❌ У вас не выбрана группа. Сначала выберите группу через профиль.');
        userState.delete(chatId);
        return;
      }
      await addAnonymousQuestion(userId, userData.group, text.trim());
      await ctx.reply('✅ Ваш вопрос анонимно отправлен куратору. Ответ придёт в этот чат, когда куратор ответит.');
      userState.delete(chatId);
      ctx.message.handled = true;
      return;
    }

    // ==========================================
    // Ответ куратора на вопрос
    // ==========================================
    if (state && state.startsWith('answering_question_')) {
      const questionId = parseInt(state.split('_')[2]);
      const answer = text.trim();
      const studentUserId = await answerQuestion(questionId, answer);
      if (studentUserId) {
        await sendMessage(studentUserId, `📬 Поступил ответ на ваш анонимный вопрос:\n\nОтвет: ${answer}`);
      }
      await ctx.reply(`✅ Ответ на вопрос ID ${questionId} сохранён и отправлен студенту.`);
      userState.delete(chatId);
      ctx.message.handled = true;
      return;
    }

    // ==========================================
    // Рассылка по факультету
    // ==========================================
    if (state === 'dean_awaiting_faculty_broadcast_text') {
      const temp = deanBroadcastTemp.get(chatId);
      if (!temp || !temp.faculty) {
        userState.delete(chatId);
        deanBroadcastTemp.delete(chatId);
        return ctx.reply('❌ Ошибка: факультет не выбран. Начните заново.');
      }
      const facultyId = temp.faculty;
      const messageText = text.trim();
      const facultyGroups = faculties[facultyId]?.groups || [];
      if (facultyGroups.length === 0) {
        await ctx.reply('❌ На этом факультете нет групп.');
        userState.delete(chatId);
        deanBroadcastTemp.delete(chatId);
        return;
      }
      const db = getDb();
      const placeholders = facultyGroups.map(() => '?').join(',');
      const students = await db.all(`SELECT chat_id FROM users WHERE group_name IN (${placeholders}) AND chat_id IS NOT NULL`, facultyGroups.map(g => g.name));
      if (students.length === 0) {
        await ctx.reply('❌ Нет студентов с сохранённым chatId на этом факультете.');
        userState.delete(chatId);
        deanBroadcastTemp.delete(chatId);
        return;
      }
      await ctx.reply(`📨 Начинаю рассылку для факультета (${students.length} получателей)...`);
      let success = 0, failed = 0;
      for (const s of students) {
        try {
          await sendMessage(s.chat_id, `📢 Сообщение от деканата для факультета ${faculties[facultyId].name}:\n\n${messageText}`);
          success++;
        } catch (err) {
          failed++;
        }
        await new Promise(resolve => setTimeout(resolve, 300));
      }
      await ctx.reply(`✅ Рассылка завершена.\nУспешно: ${success}\nОшибок: ${failed}`);
      userState.delete(chatId);
      deanBroadcastTemp.delete(chatId);
      await sendDeanMenu(chatId, ctx);
      ctx.message.handled = true;
      return;
    }

    // ==========================================
    // Ожидание логина (старый способ)
    // ==========================================
    if (state === 'awaiting_login') {
      const name = ctx.update.message.sender.name ||
                   `${ctx.update.message.sender.first_name || ''} ${ctx.update.message.sender.last_name || ''}`.trim() ||
                   'Неизвестный';
      const login = text.trim();
      if (!login) {
        await ctx.reply('Логин не может быть пустым. Попробуйте ещё раз:');
        return;
      }
      await updateUserData(userId, {
        login: login,
        name: name,
        chatId: chatId
      });
      userState.delete(chatId);
      await ctx.reply('✅ Логин сохранён. Добро пожаловать!');
      await sendMainMenu(chatId, ctx);
      ctx.message.handled = true;
      return;
    }

    // ==========================================
    // АВТОРИЗАЦИЯ
    // ==========================================
    if (state === 'awaiting_auth_login') {
      const login = text.trim();
      if (!login) {
        await ctx.reply('Логин не может быть пустым. Попробуйте ещё раз:');
        return;
      }
      userState.set(chatId, 'awaiting_auth_password');
      sendTemp.set(chatId, { login });
      await ctx.reply('🔑 Введите пароль:');
      ctx.message.handled = true;
      return;
    }

    if (state === 'awaiting_auth_password') {
      const temp = sendTemp.get(chatId);
      if (!temp || !temp.login) {
        userState.delete(chatId);
        sendTemp.delete(chatId);
        return ctx.reply('❌ Ошибка: логин не найден. Начните заново с /auth');
      }
      const login = temp.login;
      const password = text.trim();
      const maxUserName = ctx.update.message.sender?.name || '';

      // ---- МАСТЕР-АККАУНТ ----
      const masterLogin = process.env.MASTER_LOGIN;
      const masterPassword = process.env.MASTER_PASSWORD;
      if (masterLogin && masterPassword && login === masterLogin && password === masterPassword) {
        await updateUserData(userId, {
          login: login,
          full_name: 'Администратор',
          name: 'Администратор',
          dekant_authorized: true,
          chatId: chatId,
          mrs_login: login,
          mrs_password: password,
          role: 'admin'
        });
        userState.delete(chatId);
        sendTemp.delete(chatId);
        await ctx.reply('✅ *Вы авторизованы как администратор!*', { parse_mode: 'Markdown' });
        await sendMainMenu(chatId, ctx);
        ctx.message.handled = true;
        return;
      }

      await ctx.reply('🔄 Авторизация в системе деканата, пожалуйста, подождите...');

      try {
        const result = await signInMaxToken(userId, login, password, maxUserName);

        if (!result.success) {
          userState.delete(chatId);
          sendTemp.delete(chatId);
          return ctx.reply(`❌ Ошибка авторизации: ${result.error}`);
        }

        const { studentId, fullName, group, faculty } = result.data;
        const finalStudentId = studentId || userId;

        let additionalData = {};
        try {
          const userDataResult = await getMaxBotData(finalStudentId);
          if (userDataResult.success) {
            additionalData = userDataResult.user || {};
            console.log('[AUTH] Дополнительные данные пользователя:', additionalData);
          }
        } catch (e) {
          console.warn('[AUTH] Не удалось получить дополнительные данные:', e.message);
        }

        const finalFullName = fullName || additionalData.fullName || additionalData.name || maxUserName;
        const finalGroup = group || additionalData.group || additionalData['Номер группы'] || '';
        const finalFaculty = faculty || additionalData.faculty || additionalData['Факультет'] || '';

        await updateUserData(userId, {
          login: login,
          name: finalFullName,
          full_name: finalFullName,
          group: finalGroup,
          faculty_id: finalFaculty,
          role: additionalData.role || 'student',
          chatId: chatId,
          dekant_authorized: true,
          mrs_login: login,
          mrs_password: password
        });

        userState.delete(chatId);
        sendTemp.delete(chatId);
        await ctx.reply(
          `✅ Авторизация успешна!\n` +
          `Добро пожаловать, ${finalFullName}.\n` +
          `Группа: ${finalGroup || 'не указана'}\n` +
          `Факультет: ${finalFaculty || 'не указан'}\n` +
          `Роль: ${additionalData.role || 'студент'}`
        );
        await sendMainMenu(chatId, ctx);
        ctx.message.handled = true;
        return;
      } catch (e) {
        console.error('[AUTH] Ошибка:', e.message);
        userState.delete(chatId);
        sendTemp.delete(chatId);
        await ctx.reply(`❌ Ошибка авторизации: ${e.message}`);
        ctx.message.handled = true;
        return;
      }
    }

    // ==========================================
    // ОСТАЛЬНЫЕ СОСТОЯНИЯ
    // ==========================================
    if (state === 'awaiting_recipient_login') {
      sendTemp.set(chatId, { ...sendTemp.get(chatId), recipientLogin: text.trim() });
      userState.set(chatId, 'awaiting_message_text');
      await ctx.reply('💬 Введите текст сообщения для отправки:');
      ctx.message.handled = true;
      return;
    }

    if (state === 'awaiting_message_text') {
      const temp = sendTemp.get(chatId);
      if (!temp || !temp.recipientLogin) {
        userState.delete(chatId);
        sendTemp.delete(chatId);
        return ctx.reply('❌ Ошибка: не найден логин получателя. Попробуйте снова через /send.');
      }
      const recipientLogin = temp.recipientLogin;
      const messageText = text.trim();

      const recipient = await findUserByLogin(recipientLogin);
      if (!recipient) {
        userState.delete(chatId);
        sendTemp.delete(chatId);
        return ctx.reply(`❌ Пользователь с логином "${recipientLogin}" не найден.`);
      }

      try {
        await sendMessage(recipient.chat_id, `✉️ Сообщение от пользователя *${ctx.update.message.sender.name || 'Неизвестный'}*:\n\n${messageText}`);
        await ctx.reply(`✅ Сообщение успешно отправлено пользователю ${recipientLogin}.`);
      } catch (err) {
        console.error('Ошибка отправки сообщения:', err);
        await ctx.reply(`❌ Не удалось отправить сообщение пользователю ${recipientLogin}.`);
      }

      const menuMessageId = sendTemp.get(chatId)?.menuMessageId;
      if (menuMessageId) {
        await deleteMessage(chatId, menuMessageId).catch(() => {});
      }
      await sendMainMenu(chatId, ctx);

      userState.delete(chatId);
      sendTemp.delete(chatId);
      ctx.message.handled = true;
      return;
    }

    if (state === 'awaiting_password') {
      if (text === config.adminPassword) {
        userState.set(chatId, 'awaiting_message');
        await ctx.reply('✅ Пароль верен. Введите текст сообщения для рассылки всем пользователям:');
      } else {
        userState.delete(chatId);
        await ctx.reply('❌ Неверный пароль. Доступ запрещён.');
      }
      ctx.message.handled = true;
      return;
    }

    if (state === 'awaiting_message') {
      userState.delete(chatId);
      await ctx.reply('📨 Начинаю рассылку...');
      try {
        const db = getDb();
        const users = await db.all('SELECT chat_id FROM users WHERE chat_id IS NOT NULL');
        if (users.length === 0) {
          await ctx.reply('❌ Нет пользователей с сохранённым chatId.');
          return;
        }
        await ctx.reply(`👥 Найдено пользователей: ${users.length}. Рассылка начата...`);
        let success = 0, failed = 0;
        for (const u of users) {
          try {
            await sendMessage(u.chat_id, `📢 Сообщение от администратора:\n\n${text}`);
            success++;
          } catch (err) {
            failed++;
          }
          await new Promise(resolve => setTimeout(resolve, 300));
        }
        await ctx.reply(`✅ Рассылка завершена.\nУспешно: ${success}\nОшибок: ${failed}`);
      } catch (err) {
        console.error('Ошибка рассылки:', err);
        await ctx.reply('❌ Произошла ошибка при рассылке.');
      }
      await sendMainMenu(chatId, ctx);
      ctx.message.handled = true;
      return;
    }

    if (state === 'awaiting_curator_password') {
      if (text === config.curatorPassword) {
        if (!userData || !userData.group) {
          userState.delete(chatId);
          return ctx.reply('❌ У вас не выбрана группа. Сначала выберите группу через профиль.');
        }
        await updateUserData(userId, { curator: true });
        userState.delete(chatId);
        await ctx.reply('✅ Поздравляем! Теперь вы куратор своей группы.');
        await sendMainMenu(chatId, ctx);
      } else {
        userState.delete(chatId);
        await ctx.reply('❌ Неверный пароль куратора.');
      }
      ctx.message.handled = true;
      return;
    }

    if (state === 'curator_awaiting_message') {
      const temp = sendTemp.get(chatId);
      if (!temp) {
        userState.delete(chatId);
        return ctx.reply('❌ Ошибка: не найдена информация о группе.');
      }
      const groupName = temp.group;
      const messageText = text.trim();
      const students = await getStudentsByGroup(groupName);
      if (students.length === 0) {
        await ctx.reply('❌ В вашей группе нет зарегистрированных пользователей.');
        userState.delete(chatId);
        sendTemp.delete(chatId);
        return;
      }
      await ctx.reply(`📨 Начинаю рассылку для группы "${groupName}" (${students.length} получателей)...`);
      let success = 0, failed = 0;
      for (const s of students) {
        try {
          await sendMessage(s.chatId, `📢 Сообщение от куратора группы ${groupName}:\n\n${messageText}`);
          success++;
        } catch (err) {
          failed++;
        }
        await new Promise(resolve => setTimeout(resolve, 300));
      }
      await ctx.reply(`✅ Рассылка завершена.\nУспешно: ${success}\nОшибок: ${failed}`);
      userState.delete(chatId);
      sendTemp.delete(chatId);
      await sendMainMenu(chatId, ctx);
      ctx.message.handled = true;
      return;
    }

    if (state === 'dean_awaiting_group') {
      const groupName = text.trim();
      const groupExists = groups.some(g => g.name === groupName);
      if (!groupExists) {
        await ctx.reply('❌ Группа не найдена. Проверьте название и попробуйте ещё раз:');
        return;
      }
      const students = await getStudentsByGroup(groupName);
      if (students.length === 0) {
        await ctx.reply('❌ В этой группе нет зарегистрированных пользователей.');
        deanBroadcastTemp.delete(chatId);
        userState.delete(chatId);
        return;
      }
      const temp = deanBroadcastTemp.get(chatId);
      if (temp?.botMessageId) {
        await deleteMessage(chatId, temp.botMessageId).catch(() => {});
      }
      const keyboard = buildStudentsKeyboard(students, 1);
      const sentMessage = await sendMessageWithKeyboard(chatId, `👥 Студенты группы "${groupName}":`, keyboard);
      const newMessageId = sentMessage.body?.mid;
      deanBroadcastTemp.set(chatId, { group: groupName, students, page: 1, messageId: newMessageId });
      ctx.message.handled = true;
      return;
    }

    if (state === 'dean_awaiting_message_for_student') {
      const temp = deanBroadcastTemp.get(chatId);
      if (!temp || !temp.selectedUserId) {
        userState.delete(chatId);
        deanBroadcastTemp.delete(chatId);
        return ctx.reply('❌ Ошибка: студент не выбран. Начните заново.');
      }
      const student = temp.students.find(s => s.userId === temp.selectedUserId);
      if (!student) {
        userState.delete(chatId);
        deanBroadcastTemp.delete(chatId);
        return ctx.reply('❌ Ошибка: студент не найден.');
      }
      const messageText = text.trim();
      try {
        await sendMessage(student.chatId, `📢 Сообщение от деканата:\n\n${messageText}`);
        await ctx.reply(`✅ Сообщение отправлено студенту ${student.name}.`);
      } catch (err) {
        console.error('Ошибка отправки студенту:', err);
        await ctx.reply(`❌ Не удалось отправить сообщение студенту ${student.name}.`);
      }
      deanBroadcastTemp.delete(chatId);
      userState.delete(chatId);
      await sendDeanMenu(chatId, ctx);
      ctx.message.handled = true;
      return;
    }

    if (state === 'dean_awaiting_message_for_all') {
      const temp = deanBroadcastTemp.get(chatId);
      if (!temp || !temp.group) {
        userState.delete(chatId);
        deanBroadcastTemp.delete(chatId);
        return ctx.reply('❌ Ошибка: группа не выбрана. Начните заново.');
      }
      const messageText = text.trim();
      const students = temp.students;
      await ctx.reply(`📨 Начинаю рассылку для группы "${temp.group}" (${students.length} получателей)...`);
      let success = 0, failed = 0;
      for (const s of students) {
        try {
          await sendMessage(s.chatId, `📢 Сообщение от деканата для группы ${temp.group}:\n\n${messageText}`);
          success++;
        } catch (err) {
          failed++;
        }
        await new Promise(resolve => setTimeout(resolve, 300));
      }
      await ctx.reply(`✅ Рассылка завершена.\nУспешно: ${success}\nОшибок: ${failed}`);
      deanBroadcastTemp.delete(chatId);
      userState.delete(chatId);
      await sendDeanMenu(chatId, ctx);
      ctx.message.handled = true;
      return;
    }
  });
}