(function () {
  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderMarkdown(md) {
    const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
    const html = [];
    let inUl = false;
    let inOl = false;

    const closeLists = () => {
      if (inUl) {
        html.push('</ul>');
        inUl = false;
      }
      if (inOl) {
        html.push('</ol>');
        inOl = false;
      }
    };

    const inlineFormat = (text) => {
      let s = escapeHtml(text);
      s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
      s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');
      return s;
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        closeLists();
        continue;
      }
      if (line.startsWith('### ')) {
        closeLists();
        html.push(`<h3>${inlineFormat(line.slice(4))}</h3>`);
      } else if (line.startsWith('## ')) {
        closeLists();
        html.push(`<h2>${inlineFormat(line.slice(3))}</h2>`);
      } else if (line.startsWith('# ')) {
        closeLists();
        html.push(`<h2>${inlineFormat(line.slice(2))}</h2>`);
      } else if (line.startsWith('> ')) {
        closeLists();
        html.push(`<blockquote>${inlineFormat(line.slice(2))}</blockquote>`);
      } else if (/^[-*]\s+/.test(line)) {
        if (inOl) {
          html.push('</ol>');
          inOl = false;
        }
        if (!inUl) {
          html.push('<ul>');
          inUl = true;
        }
        html.push(`<li>${inlineFormat(line.replace(/^[-*]\s+/, ''))}</li>`);
      } else if (/^\d+\.\s+/.test(line)) {
        if (inUl) {
          html.push('</ul>');
          inUl = false;
        }
        if (!inOl) {
          html.push('<ol>');
          inOl = true;
        }
        html.push(`<li>${inlineFormat(line.replace(/^\d+\.\s+/, ''))}</li>`);
      } else {
        closeLists();
        html.push(`<p>${inlineFormat(line)}</p>`);
      }
    }
    closeLists();
    return html.join('\n');
  }

  function tagLabel(tag) {
    const labels = {
      announcement: 'Анонс',
      patch: 'Обновление',
      mechanics: 'Разработка',
      art: 'Арт'
    };
    return labels[tag] || 'Новость';
  }

  function formatDate(dateStr) {
    if (!dateStr) return '';
    const iso = dateStr.includes('T') ? dateStr : dateStr.replace(' ', 'T') + 'Z';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return dateStr;
    return d.toLocaleDateString('ru-RU', {
      year: 'numeric',
      month: 'long',
      day: 'numeric'
    });
  }

  function formatShortDate(dateStr) {
    if (!dateStr) return '';
    const iso = dateStr.includes('T') ? dateStr : dateStr.replace(' ', 'T') + 'Z';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return dateStr;
    return d.toLocaleDateString('ru-RU');
  }

  function createCompactCard(post) {
    const title = post.title_ru || post.title_en || '';
    const summary = post.summary_ru || (post.content_ru || '').slice(0, 90) + '...';
    const link = document.createElement('a');
    link.className = 'news-mini-card';
    link.href = `/news/${encodeURIComponent(post.slug)}`;
    link.innerHTML = `
      <div class="news-kicker">${escapeHtml(tagLabel(post.tag))} • ${escapeHtml(formatShortDate(post.created_at))}</div>
      <h3>${escapeHtml(title)}</h3>
      <p>${escapeHtml(summary)}</p>
    `;
    return link;
  }

  function createPostCard(post, onOpen) {
    const title = post.title_ru || post.title_en || '';
    const summary = post.summary_ru || (post.content_ru || '').slice(0, 140) + '...';
    const coverHtml = post.cover_image
      ? `<img src="${escapeHtml(post.cover_image)}" alt="${escapeHtml(title)}" loading="lazy">`
      : `<div class="post-cover-placeholder">JACKPOT GRID</div>`;

    const card = document.createElement('article');
    card.className = 'post-card';
    card.innerHTML = `
      <div class="post-card-top">
        <div class="news-kicker" style="margin:0;">${escapeHtml(tagLabel(post.tag))} • ${escapeHtml(formatDate(post.created_at))}</div>
      </div>
      <div class="post-cover">${coverHtml}</div>
      <div class="post-body">
        <h3 class="post-title">${escapeHtml(title)}</h3>
        <p class="post-summary">${escapeHtml(summary)}</p>
        <div>
          <a href="/news/${encodeURIComponent(post.slug)}" class="read-more-link">Читать полностью →</a>
        </div>
      </div>
    `;

    card.querySelector('.read-more-link').addEventListener('click', (e) => {
      if (onOpen) {
        e.preventDefault();
        onOpen(post);
      }
    });

    return card;
  }

  function openPostModal(post) {
    const modal = document.getElementById('postModal');
    const body = document.getElementById('postModalBody');
    if (!modal || !body || !post) return;
    const title = post.title_ru || post.title_en || '';
    const content = post.content_ru || post.content_en || '';
    const author = post.author_name && post.author_name.trim()
      ? post.author_name
      : 'Команда разработки';

    body.innerHTML = `
      <div class="news-kicker" style="margin-bottom:0.5rem;">
        ${escapeHtml(tagLabel(post.tag))} • ${escapeHtml(formatDate(post.created_at))} • ${escapeHtml(author)}
      </div>
      <h2 style="font-family:var(--font-display);color:var(--stone-dark);margin:0 0 1.15rem;font-size:1.85rem;line-height:1.18;">
        ${escapeHtml(title)}
      </h2>
      ${
        post.cover_image
          ? `<img src="${escapeHtml(post.cover_image)}" alt="${escapeHtml(title)}" style="border-radius:4px;margin-bottom:1.25rem;max-height:320px;width:100%;object-fit:cover;border:1px solid var(--paper-border);">`
          : ''
      }
      <div class="prose">${renderMarkdown(content)}</div>
    `;

    modal.classList.add('open');
  }

  async function initDevlogGrid(options) {
    const grid = document.getElementById(options.gridId);
    if (!grid) return;
    let currentTag = 'all';
    let cachedPosts = [];

    const load = async () => {
      const limit = options.limit || 50;
      const res = await fetch(`/api/posts?tag=${encodeURIComponent(currentTag)}&limit=${limit}`);
      const data = await res.json();
      cachedPosts = data.posts || [];
      render();
    };

    const render = () => {
      grid.innerHTML = '';
      if (cachedPosts.length === 0) {
        const empty = document.createElement('p');
        empty.style.color = 'var(--text-dark-muted)';
        empty.textContent = 'Новостей пока нет.';
        grid.appendChild(empty);
        return;
      }
      for (const post of cachedPosts) {
        if (options.compact) {
          grid.appendChild(createCompactCard(post));
        } else {
          grid.appendChild(createPostCard(post, (p) => openPostModal(p)));
        }
      }
    };

    if (options.filterBarId) {
      const bar = document.getElementById(options.filterBarId);
      if (bar) {
        bar.querySelectorAll('[data-tag]').forEach((btn) => {
          btn.addEventListener('click', () => {
            bar.querySelectorAll('[data-tag]').forEach((b) => b.classList.remove('active'));
            btn.classList.add('active');
            currentTag = btn.getAttribute('data-tag') || 'all';
            load();
          });
        });
      }
    }

    const modal = document.getElementById('postModal');
    const closeBtn = document.getElementById('postModalClose');
    if (closeBtn && modal) {
      closeBtn.addEventListener('click', () => modal.classList.remove('open'));
      modal.addEventListener('click', (e) => {
        if (e.target === modal) modal.classList.remove('open');
      });
    }

    await load();

    const match = window.location.pathname.match(/^\/news\/([^/]+)$/);
    if (match) {
      const slug = decodeURIComponent(match[1]);
      const found = cachedPosts.find((p) => p.slug === slug);
      if (found) {
        openPostModal(found);
      } else {
        const res = await fetch(`/api/posts/${encodeURIComponent(slug)}`);
        if (res.ok) {
          const d = await res.json();
          if (d.post) openPostModal(d.post);
        }
      }
    }
  }

  window.JG_NEWS = {
    initDevlogGrid,
    renderMarkdown,
    openPostModal
  };
})();
