(function () {
  class DemoPlayer {
    constructor(containerId, statusDotId, statusTextId) {
      this.container = document.getElementById(containerId);
      this.statusDot = document.getElementById(statusDotId);
      this.statusText = document.getElementById(statusTextId);
      this.mode = 'checking';
      this.iframe = null;
    }

    async init() {
      if (!this.container) return;
      await this.refresh();
    }

    async refresh() {
      try {
        const res = await fetch('/api/demo/status');
        const status = await res.json();
        this.demoStatus = status;

        if (status.available && status.entryUrl) {
          this.mode = 'godot';
          this.renderGodotIframe(status.entryUrl);
        } else {
          this.mode = 'standby';
          this.renderStandby();
        }
        this.updateStatusBadge();
      } catch {
        this.mode = 'standby';
        this.renderStandby();
        this.updateStatusBadge();
      }
    }

    updateStatusBadge() {
      if (!this.statusDot || !this.statusText) return;
      if (this.mode === 'godot') {
        this.statusDot.classList.add('ready');
        this.statusText.textContent = 'Веб-сборка Godot 4.7 запущена';
      } else {
        this.statusDot.classList.remove('ready');
        this.statusText.textContent = 'Ожидание веб-сборки (/public/game/index.html)';
      }
    }

    renderGodotIframe(entryUrl) {
      this.container.innerHTML = '';
      const iframe = document.createElement('iframe');
      iframe.src = `${entryUrl}?v=${Date.now()}`;
      iframe.title = 'Демо-версия Jackpot Grid';
      iframe.allow = 'autoplay; fullscreen; gamepad; cross-origin-isolated';
      iframe.setAttribute('allowfullscreen', 'true');
      this.iframe = iframe;
      this.container.appendChild(iframe);
    }

    renderStandby() {
      this.container.innerHTML = `
        <div class="demo-standby">
          <div class="demo-standby-card">
            <h2>Сборка игры пока не загружена</h2>
            <p>
              После загрузки архива <code>.zip</code> с экспортом Godot 4.7 через
              админ-панель игра сразу откроется в этом окне.
            </p>
            <a href="/about" class="btn btn-game">Узнать об игре</a>
          </div>
        </div>
      `;
    }

    requestFullscreen() {
      const target = this.iframe || this.container;
      if (!target) return;
      if (target.requestFullscreen) {
        target.requestFullscreen().catch(() => {});
      }
    }
  }

  window.DemoPlayer = DemoPlayer;
})();
