const API_BASE = '';

// Генерация ID
function generateClientId() {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const letter = letters[Math.floor(Math.random() * letters.length)];
  const number = Math.floor(10 + Math.random() * 90);
  return `${letter}${number}`;
}

// Генерация следующего ID (A00..Z99)
let currentIdIndex = 0;
const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const numbers = Array.from({ length: 100 }, (_, i) => i.toString().padStart(2, '0')); // '00'..'99'
const idPool = [];
for (const l of letters) {
  for (const n of numbers) {
    idPool.push(`${l}${n}`);
  }
}
// Если нужно сохранять состояние между перезапусками, можно читать/писать файл.
function getNextId() {
  const id = idPool[currentIdIndex % idPool.length];
  currentIdIndex++;
  return id;
}

app.get('/api/get-next-id', (req, res) => {
  const nextId = getNextId();
  res.json({ id: nextId });
});

function displayClientId() {
  const idSpan = document.getElementById('clientIdDisplay');
  if (idSpan) idSpan.textContent = currentClientId;
}

document.getElementById('refreshIdBtn')?.addEventListener('click', () => {
  const newId = generateClientId();
  localStorage.setItem('dean_client_id', newId);
  currentClientId = newId;
  displayClientId();
  showMessage('Идентификатор изменён', 'info');
});

// Кастомные дропдауны
function initCustomSelect(wrapperId, onChange) {
  const wrapper = document.getElementById(wrapperId);
  if (!wrapper) return;
  const trigger = wrapper.querySelector('.select-trigger');
  const optionsContainer = wrapper.querySelector('.select-options');
  const valueSpan = wrapper.querySelector('.select-value');

  function closeAll() {
    document.querySelectorAll('.custom-select.open').forEach(sel => {
      sel.classList.remove('open');
    });
  }

  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    const isOpen = wrapper.classList.contains('open');
    closeAll();
    if (!isOpen) wrapper.classList.add('open');
  });

  function bindOptions() {
    wrapper.querySelectorAll('.select-option').forEach(opt => {
      opt.removeEventListener('click', opt._handler);
      const handler = () => {
        const value = opt.getAttribute('data-value');
        const text = opt.textContent;
        valueSpan.textContent = text;
        wrapper.classList.remove('open');
        wrapper.querySelectorAll('.select-option').forEach(o => o.classList.remove('selected'));
        opt.classList.add('selected');
        if (onChange) onChange(value, text);
      };
      opt.addEventListener('click', handler);
      opt._handler = handler;
    });
  }

  const observer = new MutationObserver(() => bindOptions());
  observer.observe(optionsContainer, { childList: true });
  bindOptions();

  document.addEventListener('click', closeAll);
}

// Загрузка факультетов
async function loadFaculties() {
  const res = await fetch(`${API_BASE}/api/faculties`);
  const faculties = await res.json();
  const optionsContainer = document.querySelector('#facultySelectWrapper .select-options');
  optionsContainer.innerHTML = '';
  faculties.forEach(f => {
    const div = document.createElement('div');
    div.className = 'select-option';
    div.setAttribute('data-value', f.id);
    div.textContent = f.name;
    optionsContainer.appendChild(div);
  });
  const triggerSpan = document.querySelector('#facultySelectWrapper .select-value');
  triggerSpan.textContent = 'Выберите факультет';
  document.querySelectorAll('#facultySelectWrapper .select-option').forEach(opt => opt.classList.remove('selected'));
  initCustomSelect('facultySelectWrapper', (value, text) => {
    if (value) loadFreeSlots();
  });
}

// Загрузка курсов
async function loadCourses() {
  const res = await fetch(`${API_BASE}/api/courses`);
  const courses = await res.json();
  const optionsContainer = document.querySelector('#courseSelectWrapper .select-options');
  optionsContainer.innerHTML = '';
  courses.forEach(c => {
    const div = document.createElement('div');
    div.className = 'select-option';
    div.setAttribute('data-value', c);
    div.textContent = `${c} курс`;
    optionsContainer.appendChild(div);
  });
  const triggerSpan = document.querySelector('#courseSelectWrapper .select-value');
  triggerSpan.textContent = 'Выберите курс';
  document.querySelectorAll('#courseSelectWrapper .select-option').forEach(opt => opt.classList.remove('selected'));
  initCustomSelect('courseSelectWrapper', () => loadFreeSlots());
}

// Загрузка свободных слотов
async function loadFreeSlots() {
  const facultyWrapper = document.getElementById('facultySelectWrapper');
  const courseWrapper = document.getElementById('courseSelectWrapper');
  const facultyValue = facultyWrapper.querySelector('.select-option.selected')?.getAttribute('data-value') || '';
  const courseValue = courseWrapper.querySelector('.select-option.selected')?.getAttribute('data-value') || '';
  if (!facultyValue || !courseValue) return;

  const res = await fetch(`${API_BASE}/api/free-slots`);
  const slots = await res.json();
  const optionsContainer = document.querySelector('#slotSelectWrapper .select-options');
  const triggerSpan = document.querySelector('#slotSelectWrapper .select-value');
  
  if (!slots.length) {
    optionsContainer.innerHTML = '<div class="select-option" data-value="">Нет свободных слотов на ближайшие 3 часа</div>';
    triggerSpan.textContent = 'Нет свободных слотов';
    initCustomSelect('slotSelectWrapper', () => {});
    return;
  }
  
  optionsContainer.innerHTML = '';
  slots.forEach(slot => {
    const div = document.createElement('div');
    div.className = 'select-option';
    div.setAttribute('data-value', JSON.stringify({ date: slot.date, time: slot.time }));
    div.textContent = `${slot.date} в ${slot.time}`;
    optionsContainer.appendChild(div);
  });
  triggerSpan.textContent = 'Выберите время';
  // Переинициализируем дропдаун времени, чтобы опции появились
  initCustomSelect('slotSelectWrapper', () => {});
}

function showMessage(msg, type = 'error') {
  const msgDiv = document.getElementById('bookingMessage');
  const color = type === 'success' ? '#2c6e2c' : '#b85c00';
  msgDiv.innerHTML = `<p style="color:${color}">${msg}</p>`;
  setTimeout(() => {
    if (msgDiv.innerHTML === `<p style="color:${color}">${msg}</p>`) msgDiv.innerHTML = '';
  }, 5000);
}

document.getElementById('bookBtn').addEventListener('click', async () => {
  const facultyWrapper = document.getElementById('facultySelectWrapper');
  const courseWrapper = document.getElementById('courseSelectWrapper');
  const slotWrapper = document.getElementById('slotSelectWrapper');
  const faculty = facultyWrapper.querySelector('.select-option.selected')?.getAttribute('data-value');
  const course = courseWrapper.querySelector('.select-option.selected')?.getAttribute('data-value');
  const slotData = slotWrapper.querySelector('.select-option.selected')?.getAttribute('data-value');
  
  if (!faculty || !course || !slotData) {
    alert('Заполните все поля и выберите время');
    return;
  }
  const { date, time } = JSON.parse(slotData);
  const clientId = currentClientId;
  if (!clientId) {
    showMessage('Ошибка: не удалось определить идентификатор', 'error');
    return;
  }
  const res = await fetch(`${API_BASE}/api/appointment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId, faculty, course, date, time })
  });
  const data = await res.json();
  if (res.ok) {
    showMessage('✅ Вы записаны! Уведомление отправлено в деканат.', 'success');
    // Сбросить выбор слота
    const slotOptions = document.querySelector('#slotSelectWrapper .select-options');
    slotOptions.innerHTML = '<div class="select-option" data-value="">Нет доступных слотов</div>';
    const triggerSpan = document.querySelector('#slotSelectWrapper .select-value');
    triggerSpan.textContent = '— сначала выберите факультет и курс —';
    loadFreeSlots(); // обновить слоты
  } else {
    showMessage(`❌ Ошибка: ${data.error || 'Попробуйте позже'}`, 'error');
  }
});

// Деканат
document.getElementById('loadDeanBtn').addEventListener('click', async () => {
  const password = document.getElementById('deanPassword').value;
  const res = await fetch(`${API_BASE}/api/dean/appointments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password })
  });
  const data = await res.json();
  const listDiv = document.getElementById('deanList');
  if (!res.ok) {
    listDiv.innerHTML = `<p style="color:#b85c00">❌ ${data.error || 'Неверный пароль'}</p>`;
    return;
  }
  if (data.length === 0) {
    listDiv.innerHTML = '<p>📭 Нет записей на ближайшие 3 часа.</p>';
  } else {
    let html = '<ul>';
    data.forEach(a => {
      html += `<li>❄️ ${a.date} — <strong>${a.user_name}</strong> (${a.faculty || '?'}, ${a.course || '?'} курс) — ${a.time}</li>`;
    });
    html += '</ul>';
    listDiv.innerHTML = html;
  }
});

// Инициализация
currentClientId = getOrCreateClientId();
displayClientId();

// Вкладки
document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    document.querySelectorAll('.tab-content').forEach(tab => tab.classList.remove('active'));
    document.getElementById(`${btn.dataset.tab}-tab`).classList.add('active');
    if (btn.dataset.tab === 'booking') {
      loadFaculties();
      loadCourses();
    }
  });
});

async function updateQueueWidget() {
  try {
    const res = await fetch('/api/queue/public');
    const data = await res.json();
    document.getElementById('currentNumber').innerText = data.current || '—';
    document.getElementById('nextNumbers').innerText = data.next.join(', ') || '—';
  } catch (e) {
    console.error('Ошибка обновления очереди', e);
  }
}
setInterval(updateQueueWidget, 5000);
updateQueueWidget();

// Стартовая загрузка
loadFaculties();
loadCourses();