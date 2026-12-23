(function () {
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

  document.addEventListener('DOMContentLoaded', () => {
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
  });
})();
