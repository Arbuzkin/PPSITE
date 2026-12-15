const path = require('node:path');
const fs = require('node:fs');
const mysql = require('mysql2/promise');

const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const DB_CONFIG = {
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD ?? '',
  database: process.env.DB_NAME || 'jackpot_grid'
};

const pool = mysql.createPool({
  host: DB_CONFIG.host,
  port: DB_CONFIG.port,
  user: DB_CONFIG.user,
  password: DB_CONFIG.password,
  database: DB_CONFIG.database,
  charset: 'utf8mb4',
  dateStrings: true,
  waitForConnections: true,
  connectionLimit: 10
});

const ACCURATE_SEEDS = [
  {
    slug: 'devlog-01-slot-reel-and-4x3-grid',
    title_ru: 'Дневник #1: Слот-барабан и тактическая сетка 4×3',
    title_en: '',
    summary_ru: 'Как работает основной цикл Jackpot Grid: вращение 3-барабанного слота, удержание карты «Замком», джекпот и расстановка отряда на доске 4×3.',
    summary_en: '',
    content_ru: `## Боевой цикл Jackpot Grid

**Jackpot Grid** — пошагово-тактический автобатлер на движке Godot 4.7 (GL Compatibility, 1280×720), объединяющий механику 3-барабанного казино-слота и позиционирование на доске **4×3**.

### Как устроен каждый раунд
1. **Фаза Барабана:** вращение трёх слотов с возможностью удержать нужную ячейку кнопкой **«Замок»** (за 4$ или бесплатно с талисманом). На лентах выпадают бойцы, навыки, монеты (+2$, +3$, +5$), рероллы и пустышки. Совпадение трёх одинаковых карт даёт **Джекпот** — игрок забирает сразу всю тройку.
2. **Тактическая доска 4×3:** 12 клеток разделены на 4 линии — **ТЫЛ**, **ЦЕНТР**, **АВАНГАРД** и **ФРОНТ**. Одинаковые бойцы на доске объединяются в усиленную **★-версию**.
3. **6 фракций с порогами 2 / 4:** Карты, Кости, Фишка, Хайроллер, Слот и Поддержка.

> *«Правильное положение стрелков в ТЫЛУ и крепких защитников во ФРОНТЕ решает исход боя ещё до первого удара.»*`,
    content_en: '',
    tag: 'announcement',
    version: 'v0.1.0',
    cover_image: '/assets/shot-prep.jpg',
    author_name: 'Команда разработки',
    created_at: '2026-11-28 18:00:00'
  },
  {
    slug: 'devlog-02-weather-wheel-and-relic-shop',
    title_ru: 'Дневник #2: Колесо Погоды, лавка талисманов и 3 акта',
    title_en: '',
    summary_ru: 'Разбор 10-секторного Колеса Погоды перед схваткой, пассивных талисманов в лавке и боссов трёх актов с правилом «Аудит».',
    summary_en: '',
    content_ru: `## Непредсказуемость поля и экономика забега

Помимо состава отряда на исход каждого раунда влияют погодные модификаторы, события маршрута и пассивные артефакты.

### Ключевые системы прогрессии
- **Колесо Погоды (10 секторов):** перед боем рулетка выбирает одно из 6 состояний — *Ясная*, *Золотой ливень* (+1$ за убийство), *Магнитная буря*, *Болотный туман*, *Высокий накал* (+2 АТК всем) или *Ветер удачи* (+25% шанс крита).
- **Лавка талисманов (16 реликвий):** «Магнит удачи», «Кредитная линия» (баланс до -20$), «Без лимита», «Мотор реролла», «Корона слияния» и другие.
- **События маршрута и Боссы:** на карте встречаются *Костёр*, *Ломбард*, *Шатёр*, *Святилище*, а в финале актов ждут **Владыка Поляны**, **Барон Болота** и **Император Казино** с особым правилом **«Аудит»**.`,
    content_en: '',
    tag: 'mechanics',
    version: 'v0.2.4',
    cover_image: '/assets/shot-battle.jpg',
    author_name: 'Команда разработки',
    created_at: '2026-12-03 14:30:00'
  },
  {
    slug: 'devlog-03-web-portal-and-godot47-pipeline',
    title_ru: 'Дневник #3: Многостраничный веб-портал и подготовка веб-демо',
    title_en: '',
    summary_ru: 'Структура сайта из четырёх разделов (Главная, Об игре, Демо, Новости) и настройка заголовков COOP/COEP для запуска сборки Godot 4.7 в браузере.',
    summary_en: '',
    content_ru: `## Единый портал проекта Jackpot Grid

Веб-портал построен на лаконичной **многостраничной архитектуре** с прямой навигацией:

- **Главная («/»)** — главный баннер с реальным артом, краткое введение в игру, три карточки основного цикла и лента свежих записей.
- **Об игре (/about)** — наглядный разбор механики барабана и тактической сетки 4×3 с кадрами интерфейса и галереей игры.
- **Демо (/play)** — выделенный плеер 1280×720 с заголовками \`Cross-Origin-Opener-Policy: same-origin\` и \`Cross-Origin-Embedder-Policy: credentialless\` для HTML5-экспорта Godot 4.7.
- **Новости (/news)** — фильтруемая лента обновлений и закрытая админ-панель \`/admin\` для публикации постов и загрузки \`.zip\`-архива игры.`,
    content_en: '',
    tag: 'patch',
    version: 'v0.3.0-web',
    cover_image: '/assets/shot-shop.jpg',
    author_name: 'Команда разработки',
    created_at: '2026-12-06 20:15:00'
  },
  {
    slug: 'devlog-04-pixel-art-and-3d-reels',
    title_ru: 'Дневник #4: Большое визуальное обновление — пиксель-арт и 3D-барабан',
    title_en: '',
    summary_ru: 'Полный визуальный редизайн игры: пиксельная графика арены и бойцов, деревянно-латунный интерфейс, объёмный 3D-барабан, Главное меню и Дерево навыков.',
    summary_en: '',
    content_ru: `## Новое визуальное оформление Jackpot Grid

Игра **Jackpot Grid** перешла на целостный пиксель-арт стиль и получила полностью переработанный интерфейс, новые экраны прогрессии и веб-сборку для запуска прямо на сайте.

### Что изменилось в визуале и интерфейсе
1. **Единый пиксель-арт стиль (UiTheme и графика):** полностью перерисованы фон ночной лесной арены с каменной переправой, пиксельные спрайты всех союзников и врагов, иконки характеристик, статусов и погоды, а также покадровые VFX-эффекты ударов и стихийных модификаторов.
2. **Текстурированный настольный UI и шрифты:** плоские рамки заменены фактурными панелями и кнопками (дерево, латунь, пергамент, сланец и зелёное сукно), а весь интерфейс переведён на чёткий пиксельный шрифт без сглаживания.
3. **Объёмный 3D-барабан (SlotReels3D):** вместо плоских слотов теперь вращается трёхмерный восьмигранный барабан с латунными указателями линии выплат, фиксаторами удержания («Замок») и рычагом.
4. **Главное меню и Дерево навыков:** добавлен стартовый экран со статистикой забегов и изученными рецептами скрещиваний, отдельное Дерево навыков за Короны, а на основном экране появились компактная панель скрещиваний и обновлённый Бестиарий.

> *«Попробовать обновлённую версию игры прямо в браузере уже можно на странице «Демо».»*`,
    content_en: '',
    tag: 'patch',
    version: 'v0.4.0',
    cover_image: '/assets/shot-menu.jpg',
    author_name: 'Команда разработки',
    created_at: '2026-12-15 16:40:00'
  }
];

async function syncSeedPosts() {
  await pool.query(`
    UPDATE posts
    SET author_name = 'Команда разработки'
    WHERE author_name = 'Администратор' OR TRIM(author_name) = ''
  `);

  for (const s of ACCURATE_SEEDS) {
    const [existing] = await pool.query('SELECT id FROM posts WHERE slug = ? LIMIT 1', [s.slug]);
    if (existing.length > 0) {
      await pool.query(
        `
          UPDATE posts SET
            title_ru = ?, title_en = ?, summary_ru = ?, summary_en = ?,
            content_ru = ?, content_en = ?, tag = ?, version = ?, cover_image = ?,
            author_name = ?, created_at = ?, updated_at = NOW()
          WHERE slug = ?
        `,
        [
          s.title_ru,
          s.title_en,
          s.summary_ru,
          s.summary_en,
          s.content_ru,
          s.content_en,
          s.tag,
          s.version,
          s.cover_image,
          s.author_name,
          s.created_at,
          s.slug
        ]
      );
    } else {
      await pool.query(
        `
          INSERT INTO posts (
            slug, title_ru, title_en, summary_ru, summary_en,
            content_ru, content_en, tag, version, cover_image, published, author_name, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
        `,
        [
          s.slug,
          s.title_ru,
          s.title_en,
          s.summary_ru,
          s.summary_en,
          s.content_ru,
          s.content_en,
          s.tag,
          s.version,
          s.cover_image,
          s.author_name,
          s.created_at
        ]
      );
    }
  }
}

async function initDatabase() {
  const safeDbName = DB_CONFIG.database.replace(/[^a-zA-Z0-9_]/g, '') || 'jackpot_grid';
  const bootstrapConn = await mysql.createConnection({
    host: DB_CONFIG.host,
    port: DB_CONFIG.port,
    user: DB_CONFIG.user,
    password: DB_CONFIG.password,
    charset: 'utf8mb4'
  });

  try {
    await bootstrapConn.query(
      `CREATE DATABASE IF NOT EXISTS \`${safeDbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
    );
  } finally {
    await bootstrapConn.end();
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS admins (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      username VARCHAR(64) NOT NULL UNIQUE,
      display_name VARCHAR(128) NOT NULL,
      password_hash VARCHAR(255) NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      token VARCHAR(128) NOT NULL PRIMARY KEY,
      admin_id INT UNSIGNED NOT NULL,
      expires_at VARCHAR(64) NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT fk_sessions_admin FOREIGN KEY (admin_id) REFERENCES admins(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS invite_codes (
      code VARCHAR(64) NOT NULL PRIMARY KEY,
      created_by INT UNSIGNED NULL,
      used_by INT UNSIGNED NULL,
      used_at DATETIME NULL,
      expires_at VARCHAR(64) NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT fk_inv_created_by FOREIGN KEY (created_by) REFERENCES admins(id) ON DELETE SET NULL,
      CONSTRAINT fk_inv_used_by FOREIGN KEY (used_by) REFERENCES admins(id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS posts (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      slug VARCHAR(128) NOT NULL UNIQUE,
      title_ru VARCHAR(255) NOT NULL,
      title_en VARCHAR(255) NOT NULL DEFAULT '',
      summary_ru TEXT NOT NULL,
      summary_en TEXT NOT NULL,
      content_ru MEDIUMTEXT NOT NULL,
      content_en MEDIUMTEXT NOT NULL,
      tag VARCHAR(32) NOT NULL DEFAULT 'announcement',
      version VARCHAR(64) NOT NULL DEFAULT '',
      cover_image VARCHAR(255) NOT NULL DEFAULT '',
      published TINYINT(1) NOT NULL DEFAULT 1,
      author_name VARCHAR(128) NOT NULL DEFAULT 'Команда разработки',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS settings (
      setting_key VARCHAR(64) NOT NULL PRIMARY KEY,
      setting_value TEXT NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await syncSeedPosts();
}

module.exports = {
  pool,
  DB_CONFIG,
  DATA_DIR,
  initDatabase
};
