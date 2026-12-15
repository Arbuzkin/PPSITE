# Карта сайта и архитектура — Jackpot Grid

> Файл для **draw.io (diagrams.net)**: [03-sitemap.drawio](./diagrams/03-sitemap.drawio) и [jackpot-grid-sitemap.drawio](./jackpot-grid-sitemap.drawio) — откройте через *Файл → Открыть* на [app.diagrams.net](https://app.diagrams.net/) или в десктопном draw.io.

## 1. Карта сайта (4 публичных раздела + админ-контур)

```mermaid
flowchart TD
    Root["Главная («/»)"] --> About["Об игре (/about)"]
    Root --> Play["Демо-версия (/play)"]
    Root --> News["Новости разработки (/news)"]
    Root --> Login["Вход для администратора (/admin/login)\n[кнопка в подвале сайта]"]

    About --> Loop["Барабан 3 слота, сетка 4×3, погода и галерея"]
    Play --> Godot["Веб-сборка Godot 4.7 (/game/index.html)\n[COOP + COEP изоляция]"]
    News --> Article["Отдельная новость (/news/:slug)\nи фильтр по категориям"]

    Login --> Reg["Регистрация админа (/admin/register)\n[только по ключу доступа / инвайту]"]
    Reg --> Admin["Админ-панель (/admin)\n[публикации RU, загрузка .zip и инвайты]"]
```

## 2. Пайплайн добавления демо-версии из Godot 4.7

```mermaid
flowchart LR
    Godot["Godot 4.7 Editor"] -->|"Project -> Export -> Web (index.html)"| Files["index.html + .wasm + .pck + .js"]
    Files -->|"Упаковать в .zip"| Admin["Админ-панель: Загрузить ZIP"]
    Files -->|"Или скопировать вручную"| Folder["Папка public/game/"]
    Admin -->|"Распаковка"| Folder
    Folder -->|"GET /game/* с заголовками COOP + COEP"| Arena["Страница /play (iframe 16:9)"]
```
