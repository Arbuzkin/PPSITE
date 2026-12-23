(function () {
  const CAT_LABELS = {
    launch: 'Запуск игры',
    gameplay: 'Геймплей',
    account: 'Доступ и роли',
    technical: 'БД и защита',
    admin: 'Админ-панель'
  };

  const STATUS_LABELS = {
    new: 'Новая',
    in_progress: 'В работе',
    waiting_user: 'Ожидает ответа',
    resolved: 'Решена',
    closed: 'Закрыта'
  };

  const PRI_LABELS = {
    low: 'Низкий',
    normal: 'Обычный',
    high: 'Высокий',
    critical: 'Критический'
  };

  function esc(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  let currentCat = 'all';
  let currentQuery = '';

  async function loadKb() {
    const grid = document.getElementById('kbGrid');
    const params = new URLSearchParams();
    if (currentCat && currentCat !== 'all') params.set('category', currentCat);
    if (currentQuery) params.set('q', currentQuery);

    const res = await fetch('/api/kb?' + params.toString());
    if (!res.ok) {
      grid.innerHTML = '<p>Не удалось загрузить базу знаний.</p>';
      return;
    }
    const data = await res.json();
    const articles = data.articles || [];
    if (articles.length === 0) {
      grid.innerHTML = '<p style="color:#4a4642;">По вашему запросу статьи не найдены. Вы можете создать обращение ниже.</p>';
      return;
    }

    grid.innerHTML = articles
      .map(
        (a) => `
        <article class="kb-card" data-slug="${esc(a.slug)}">
          <div class="news-kicker">${esc(CAT_LABELS[a.category] || a.category)} • Просмотров: ${Number(a.views_count || 0)}</div>
          <h3>${esc(a.title)}</h3>
          <p>${esc((a.content_ru || '').replace(/[#*`>]/g, '').slice(0, 120))}...</p>
          <span class="kb-open-link">Открыть инструкцию →</span>
        </article>
      `
      )
      .join('');

    grid.querySelectorAll('.kb-card').forEach((card) => {
      card.addEventListener('click', () => openKbArticle(card.getAttribute('data-slug')));
    });
  }

  async function openKbArticle(slug) {
    const modal = document.getElementById('kbModal');
    const body = document.getElementById('kbModalBody');
    const res = await fetch('/api/kb/' + encodeURIComponent(slug));
    if (!res.ok) return;
    const data = await res.json();
    const a = data.article;
    const mdHtml = window.JG_NEWS ? window.JG_NEWS.renderMarkdown(a.content_ru) : esc(a.content_ru);
    body.innerHTML = `
      <div class="news-kicker" style="margin-bottom:0.45rem;">
        ${esc(CAT_LABELS[a.category] || a.category)} • Просмотров: ${Number(a.views_count || 0)}
        ${a.source_ticket_code ? ' • На основе ' + esc(a.source_ticket_code) : ''}
      </div>
      <h2 style="margin-top:0;font-family:var(--font-display);">${esc(a.title)}</h2>
      <div class="post-article-body">${mdHtml}</div>
    `;
    modal.classList.add('open');
    loadKb();
  }

  document.addEventListener('DOMContentLoaded', () => {
    const bar = document.getElementById('kbFilterBar');
    if (bar) {
      bar.querySelectorAll('[data-cat]').forEach((btn) => {
        btn.addEventListener('click', () => {
          bar.querySelectorAll('[data-cat]').forEach((b) => b.classList.remove('active'));
          btn.classList.add('active');
          currentCat = btn.getAttribute('data-cat') || 'all';
          loadKb();
        });
      });
    }

    const searchInput = document.getElementById('kbSearchInput');
    const searchBtn = document.getElementById('kbSearchBtn');
    const runSearch = () => {
      currentQuery = (searchInput.value || '').trim();
      loadKb();
    };
    if (searchBtn) searchBtn.addEventListener('click', runSearch);
    if (searchInput) {
      searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          runSearch();
        }
      });
    }

    const modal = document.getElementById('kbModal');
    const closeBtn = document.getElementById('kbModalClose');
    if (closeBtn && modal) {
      closeBtn.addEventListener('click', () => modal.classList.remove('open'));
      modal.addEventListener('click', (e) => {
        if (e.target === modal) modal.classList.remove('open');
      });
    }

    const ticketForm = document.getElementById('ticketForm');
    if (ticketForm) {
      ticketForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const out = document.getElementById('tktCreateResult');
        const btn = document.getElementById('tktSubmitBtn');
        btn.disabled = true;
        try {
          const res = await fetch('/api/support/tickets', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              requester_name: document.getElementById('tktName').value,
              requester_contact: document.getElementById('tktContact').value,
              category: document.getElementById('tktCategory').value,
              priority: document.getElementById('tktPriority').value,
              subject: document.getElementById('tktSubject').value,
              description: document.getElementById('tktDesc').value
            })
          });
          const data = await res.json();
          if (!res.ok) {
            out.innerHTML = `<div class="support-alert error">${esc(data.error || 'Ошибка отправки')}</div>`;
            return;
          }
          const t = data.ticket;
          out.innerHTML = `
            <div class="support-alert ok">
              <strong>Обращение зарегистрировано: <code>${esc(t.ticket_code)}</code></strong><br>
              Приоритет: ${esc(PRI_LABELS[t.priority] || t.priority)} (SLA ${Number(t.sla_hours)} ч, срок до ${esc(t.sla_due_at)}).
            </div>
          `;
          document.getElementById('tktCodeInput').value = t.ticket_code;
          ticketForm.reset();
        } finally {
          btn.disabled = false;
        }
      });
    }

    const lookupForm = document.getElementById('ticketLookupForm');
    if (lookupForm) {
      lookupForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const code = (document.getElementById('tktCodeInput').value || '').trim();
        const out = document.getElementById('tktLookupResult');
        const res = await fetch('/api/support/tickets/' + encodeURIComponent(code));
        const data = await res.json();
        if (!res.ok) {
          out.innerHTML = `<div class="support-alert error">${esc(data.error || 'Заявка не найдена')}</div>`;
          return;
        }
        const t = data.ticket;
        out.innerHTML = `
          <div class="ticket-status-card">
            <div style="display:flex;justify-content:space-between;gap:0.5rem;flex-wrap:wrap;margin-bottom:0.5rem;">
              <strong>${esc(t.ticket_code)}</strong>
              <span class="badge-status status-${esc(t.status)}">${esc(STATUS_LABELS[t.status] || t.status)}</span>
            </div>
            <div style="font-weight:700;margin-bottom:0.35rem;">${esc(t.subject)}</div>
            <div style="font-size:0.84rem;color:#4a4642;margin-bottom:0.55rem;">
              Приоритет: ${esc(PRI_LABELS[t.priority] || t.priority)} • SLA до: ${esc(t.sla_due_at)}
            </div>
            <p style="font-size:0.9rem;margin:0 0 0.65rem;">${esc(t.description)}</p>
            ${
              t.public_reply
                ? `<div class="ticket-reply-box"><strong>Ответ поддержки:</strong><br>${esc(t.public_reply)}</div>`
                : `<div style="font-size:0.86rem;color:#6c665f;">Ответ специалиста ещё готовится.</div>`
            }
          </div>
        `;
      });
    }

    loadKb();
  });
})();
