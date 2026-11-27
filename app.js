/* ============================================================================
   CODEFORGE AI — FILE 2 OF 5 — app.js
   All frontend logic. Everything live. No demo.
   7 parts inside this 1 file:
     PART 1 — APP CORE (app.js)
     PART 2 — API CONNECTOR (api.js)
     PART 3 — CONFIG READER (config.js)
     PART 4 — DEVICES (devices.js)
     PART 5 — PROJECTS (projects.js)
     PART 6 — PAYMENTS (payments.js)
     PART 7 — ADMIN (admin.js)
   ============================================================================ */

'use strict';

/* ============================================================================
   GLOBAL STATE — shared across all parts
   ============================================================================ */
const CF = {
  config: null,               // will be filled by PART 3 from FILE 4
  user: null,                 // { gmail, name, isAdmin } after login
  jwt: null,                  // token from FILE 3
  device: null,               // filled by PART 4
  currentSection: 'home',     // current visible section
  currentProject: null,       // project currently being viewed
  pollingTimers: {},          // for clearing polling intervals
  apiBaseUrl: 'https://codeforgeai-railway.up.railway.app', // overwritten by FILE 4 if present
  isPidgin: false,
  isDark: false,
  installPrompt: null,        // PWA install prompt
  feedbackOpen: false,
};

/* ============================================================================
   TINY HELPERS — used everywhere
   ============================================================================ */
const $  = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function qs(key) {
  return new URLSearchParams(window.location.search).get(key);
}

function fmtNaira(n) {
  if (n == null || isNaN(n)) return '₦0';
  return '₦' + Number(n).toLocaleString('en-NG');
}

function fmtDate(d) {
  if (!d) return '—';
  try { return new Date(d).toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short' }); }
  catch { return '—'; }
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k === 'style') node.style.cssText = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v !== undefined && v !== null) node.setAttribute(k, v);
  }
  for (const c of [].concat(children)) {
    if (c == null) continue;
    node.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

function escapeHtml(s) {
  if (s == null) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* ============================================================================
   TOAST — small popup messages
   ============================================================================ */
function toast(message, type = 'info', ms = 4000) {
  const wrap = $('#toastWrap');
  if (!wrap) return;
  const t = el('div', { class: `toast ${type}` }, message);
  wrap.appendChild(t);
  setTimeout(() => { t.style.opacity = '0'; setTimeout(() => t.remove(), 300); }, ms);
}

/* ============================================================================
   LOADING BAR — 0 → 100 on network calls
   ============================================================================ */
let loadbarActive = 0;
function loadbarStart() {
  loadbarActive++;
  const fill = $('#loadbarFill');
  if (fill) fill.style.width = '20%';
}
function loadbarDone() {
  loadbarActive = Math.max(0, loadbarActive - 1);
  if (loadbarActive === 0) {
    const fill = $('#loadbarFill');
    if (fill) {
      fill.style.width = '100%';
      setTimeout(() => { fill.style.width = '0%'; }, 350);
    }
  }
}

/* ============================================================================
   PART 1 — APP CORE
   Boots the app, routing, dark mode, Pidgin, PWA, top bar, network check.
   ============================================================================ */

const App = {
  async init() {
    console.log('[CF] Booting CodeForge AI…');

    // 1. Load saved prefs (dark mode / language) BEFORE anything else
    this.loadPrefs();

    // 2. Load config from FILE 4
    await Config.load();

    // 3. Wire top bar, bottom buttons, mobile menu
    this.wireTopbar();
    this.wireMobileMenu();
    this.wireDarkToggle();
    this.wirePidginToggle();
    this.wireSearchButton();
    this.wireNotifButton();
    this.wireInstallPrompt();

    // 4. Network check — if offline, warn
    this.checkNetwork();
    window.addEventListener('online', () => { toast('Back online', 'success'); this.checkNetwork(); });
    window.addEventListener('offline', () => { toast('No Network — Retry', 'error'); });

    // 5. Nigeria check — must complete BEFORE showing non-blocked sections
    await this.checkNigeria();

    // 6. Hash routing
    window.addEventListener('hashchange', () => this.route());
    this.route();

    // 7. Restore login if JWT exists
    if (CF.jwt) {
      try {
        const me = await API.get('/api/user');
        if (me && me.gmail) {
          CF.user = me;
          this.updateLoggedInUI();
        }
      } catch { /* token expired — ignore */ }
    }

    // 8. Track device
    Devices.track();

    // 9. Populate shared content (examples, pricing, FAQ)
    Examples.render();
    Pricing.render();
    FAQ.render();
    this.applyWhatsAppLink();

    console.log('[CF] Boot complete');
  },

  /* ---------------- preferences ---------------- */
  loadPrefs() {
    try {
      const dark = localStorage.getItem('cf.dark');
      const pidgin = localStorage.getItem('cf.pidgin');
      if (dark === '1') { document.body.classList.add('dark'); CF.isDark = true; }
      if (pidgin === '1') { CF.isPidgin = true; }
    } catch {}
  },
  savePrefs() {
    try {
      localStorage.setItem('cf.dark', CF.isDark ? '1' : '0');
      localStorage.setItem('cf.pidgin', CF.isPidgin ? '1' : '0');
    } catch {}
  },

  /* ---------------- network ---------------- */
  checkNetwork() {
    if (!navigator.onLine) {
      toast('No Network — Retry', 'error', 8000);
    }
  },

  /* ---------------- Nigeria check via IP ---------------- */
  async checkNigeria() {
    // Admin is always allowed
    if (CF.user && CF.user.isAdmin) return true;

    let result = { country: null, countryCode: null, ip: null, city: null };
    try {
      loadbarStart();
      const res = await fetch('https://ipapi.co/json/');
      if (res.ok) result = await res.json();
    } catch (e) {
      console.warn('[CF] IP check failed', e);
    } finally {
      loadbarDone();
    }

    CF.ipInfo = result;

    // Admin bypasses
    if (CF.user && CF.user.isAdmin) return true;

    // If IP is present and NOT Nigeria, block
    if (result && result.country_code && result.country_code !== 'NG') {
      // Try to bypass if user has a whitelist flag — not implemented in v1
      console.log('[CF] Blocking country:', result.country_code);
      location.hash = '#blocked';
      return false;
    }
    return true;
  },

  /* ---------------- routing ---------------- */
  route() {
    const raw = (location.hash || '#home').replace('#', '');
    const known = [
      'home','new-project','pricing','examples','dashboard','project',
      'login','profile','invoices','notifications','help','terms',
      'blocked','waitlist','admin'
    ];
    const section = known.includes(raw) ? raw : 'home';

    // Hide all
    $$('.section').forEach(s => s.classList.remove('active'));

    // Show selected
    const target = document.getElementById(section);
    if (target) target.classList.add('active');

    CF.currentSection = section;

    // Update top nav active state
    $$('.topbar-nav a, .mobile-menu a').forEach(a => {
      a.classList.toggle('active', a.dataset.nav === section);
    });

    // Notify section loader
    this.onSectionShow(section);

    // Scroll to top
    window.scrollTo({ top: 0, behavior: 'smooth' });
  },

  onSectionShow(section) {
    switch (section) {
      case 'dashboard':     Projects.loadDashboard(); break;
      case 'project':       if (CF.currentProject) Projects.loadProjectView(CF.currentProject); break;
      case 'profile':       Profile.load(); break;
      case 'invoices':      Invoices.load(); break;
      case 'notifications': Notifications.load(); break;
      case 'admin':         Admin.load(); break;
      case 'pricing':       Pricing.render(); break;
      case 'examples':      Examples.render(); break;
      case 'help':          FAQ.render(); this.applyWhatsAppLink(); break;
      case 'new-project':   Pricing.updateNewProject(); break;
    }
  },

  /* ---------------- topbar wiring ---------------- */
  wireTopbar() {
    const loginBtn = $('#topLoginBtn');
    const avatar = $('#topAvatar');
    if (loginBtn) loginBtn.addEventListener('click', () => { location.hash = '#login'; });
    if (avatar) avatar.addEventListener('click', () => { location.hash = '#profile'; });
  },

  wireMobileMenu() {
    const ham = $('#hamburger');
    const menu = $('#mobileMenu');
    if (!ham || !menu) return;
    ham.addEventListener('click', () => menu.classList.toggle('open'));
    $$('#mobileMenu a').forEach(a => a.addEventListener('click', () => menu.classList.remove('open')));
  },

  wireDarkToggle() {
    const btn = $('#darkToggle');
    if (!btn) return;
    btn.addEventListener('click', () => {
      CF.isDark = !CF.isDark;
      document.body.classList.toggle('dark', CF.isDark);
      this.savePrefs();
    });
  },

  wirePidginToggle() {
    // Press SHIFT + L to toggle Pidgin (kept simple, not on topbar to avoid clutter)
    document.addEventListener('keydown', (e) => {
      if (e.shiftKey && e.key === 'L') {
        CF.isPidgin = !CF.isPidgin;
        this.savePrefs();
        toast(CF.isPidgin ? 'Pidgin ON' : 'English ON', 'info', 2000);
        this.applyLanguage();
      }
    });
  },

  applyLanguage() {
    // Minimal Pidgin swap — full translations live in FILE 4 `translations`
    if (!CF.config || !CF.config.translations) return;
    const lang = CF.isPidgin ? 'pidgin' : 'english';
    const map = CF.config.translations[lang] || {};
    $$('[data-lang-key]').forEach(node => {
      const key = node.dataset.langKey;
      if (map[key]) node.textContent = map[key];
    });
  },

  wireSearchButton() {
    const btn = $('#searchBtn');
    if (!btn) return;
    btn.addEventListener('click', () => {
      location.hash = '#dashboard';
      setTimeout(() => $('#dashSearch')?.focus(), 250);
    });
  },

  wireNotifButton() {
    const btn = $('#notifBtn');
    if (!btn) return;
    btn.addEventListener('click', () => { location.hash = '#notifications'; });
  },

  wireInstallPrompt() {
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      CF.installPrompt = e;
    });
  },

  async promptInstall() {
    if (!CF.installPrompt) { toast('Install not available yet', 'info'); return; }
    CF.installPrompt.prompt();
    const { outcome } = await CF.installPrompt.userChoice;
    if (outcome === 'accepted') toast('Installed — check your home screen', 'success');
    CF.installPrompt = null;
  },

  /* ---------------- WhatsApp link ---------------- */
  applyWhatsAppLink() {
    const cfg = CF.config || {};
    const num = (cfg.whatsapp_number || '').replace(/\D/g, '');
    if (!num) return;
    const gmail = CF.user ? CF.user.gmail : 'not logged in';
    const projName = CF.currentProject ? CF.currentProject.name : 'no project';
    const text = encodeURIComponent(
      `Hello CodeForge,\nI need help.\nMy Gmail: ${gmail}\nMy Project: ${projName}\nMy Issue: `
    );
    const url = `https://wa.me/${num}?text=${text}`;

    ['#fabWhatsapp','#helpWhatsappBtn'].forEach(sel => {
      const a = $(sel);
      if (a) a.href = url;
    });
  },

  /* ---------------- logged in / out UI ---------------- */
  updateLoggedInUI() {
    const loginBtn = $('#topLoginBtn');
    const avatar = $('#topAvatar');
    if (CF.user) {
      if (loginBtn) loginBtn.classList.add('hidden');
      if (avatar) {
        avatar.classList.remove('hidden');
        avatar.textContent = (CF.user.gmail || '?')[0].toUpperCase();
        avatar.style.background = 'var(--gold)';
      }
    } else {
      if (loginBtn) loginBtn.classList.remove('hidden');
      if (avatar) avatar.classList.add('hidden');
    }
  }
};

/* ============================================================================
   PART 2 — API CONNECTOR
   All parts of FILE 2 call `API.*`. Never fetch directly.
   This keeps JWT + retry + network logic in ONE place.
   ============================================================================ */

const API = {
  base() { return CF.apiBaseUrl; },

  headers() {
    const h = { 'Content-Type': 'application/json' };
    if (CF.jwt) h['Authorization'] = 'Bearer ' + CF.jwt;
    return h;
  },

  async get(path, opts = {}) {
    return this._req('GET', path, null, opts);
  },
  async post(path, body, opts = {}) {
    return this._req('POST', path, body, opts);
  },

  async _req(method, path, body, opts = {}) {
    const url = this.base().replace(/\/$/, '') + path;
    const attempt = opts.attempt || 1;
    loadbarStart();
    try {
      const res = await fetch(url, {
        method,
        headers: this.headers(),
        body: body ? JSON.stringify(body) : undefined,
        credentials: 'omit'
      });

      let data = null;
      const ct = res.headers.get('content-type') || '';
      if (ct.includes('application/json')) data = await res.json();
      else data = { raw: await res.text() };

      if (!res.ok) {
        const msg = (data && (data.error || data.message)) || `HTTP ${res.status}`;
        if (res.status === 401) {
          // JWT expired → log out
          Auth.logout();
        }
        throw Object.assign(new Error(msg), { status: res.status, data });
      }
      return data;
    } catch (e) {
      if (attempt < 3 && !e.status) {
        // network error → retry after short delay
        await new Promise(r => setTimeout(r, 800 * attempt));
        return this._req(method, path, body, { ...opts, attempt: attempt + 1 });
      }
      throw e;
    } finally {
      loadbarDone();
    }
  }
};

/* ============================================================================
   PART 3 — CONFIG READER
   Fetches FILE 4 (config.json) once. Caches in memory.
   ============================================================================ */

const Config = {
  async load() {
    try {
      loadbarStart();
      const res = await fetch('config.json', { cache: 'no-store' });
      if (!res.ok) throw new Error('config.json not found');
      const json = await res.json();
      CF.config = json;

      // allow FILE 4 to override api base url
      if (json.api_base_url) CF.apiBaseUrl = json.api_base_url;

      // fill every [data-price=...] element on the page from FILE 4
      Pricing.fillAllPrices();

      // apply translations if pidgin was saved
      App.applyLanguage();

      return json;
    } catch (e) {
      console.warn('[CF] Config load failed', e);
      toast('Config failed to load — using fallback prices', 'error', 6000);
      // Fallback so UI still shows something usable
      CF.config = {
        prices: { per_part: 5000, per_file: 200, full_project: 20000 },
        whatsapp_number: '+2348012345678',
        support_gmail: 'support@codeforge.ng',
        owner_gmail: 'owner@codeforge.ng',
        maintenance: false,
        prototype_free_per_day: 1,
        languages: [
          { id: 'html-css-js', name: 'HTML / CSS / JavaScript' },
          { id: 'nextjs', name: 'Next.js' },
          { id: 'react', name: 'React' },
          { id: 'php', name: 'PHP' },
          { id: 'python', name: 'Python (Flask)' }
        ],
        examples: [],
        faq: [],
        feedback_types: [
          { id: 'bug', label: 'Bug' },
          { id: 'idea', label: 'Idea' },
          { id: 'complaint', label: 'Complaint' },
          { id: 'praise', label: 'Praise' }
        ]
      };
      return CF.config;
    } finally {
      loadbarDone();
    }
  },

  get(path, fallback = null) {
    if (!CF.config) return fallback;
    return path.split('.').reduce((o, k) => (o == null ? o : o[k]), CF.config) ?? fallback;
  }
};

/* ============================================================================
   PART 4 — DEVICES
   Detects screen size, model, OS, network, browser.
   Sends to FILE 3 so admin sees it.
   ============================================================================ */

const Devices = {
  detect() {
    const ua = navigator.userAgent;
    const d = {
      screen: `${window.screen.width}x${window.screen.height}`,
      viewport: `${window.innerWidth}x${window.innerHeight}`,
      pixelRatio: window.devicePixelRatio || 1,
      platform: navigator.platform,
      userAgent: ua,
      language: navigator.language,
      online: navigator.onLine,
      network: navigator.connection ? navigator.connection.effectiveType : null,
      browser: this.getBrowser(ua),
      os: this.getOS(ua),
      model: this.getModel(ua)
    };
    CF.device = d;
    return d;
  },

  getBrowser(ua) {
    if (/Edg\//.test(ua)) return 'Edge';
    if (/OPR\//.test(ua)) return 'Opera';
    if (/Chrome\//.test(ua) && !/Chromium/.test(ua)) return 'Chrome';
    if (/Firefox\//.test(ua)) return 'Firefox';
    if (/Safari\//.test(ua) && !/Chrome/.test(ua)) return 'Safari';
    return 'Unknown';
  },

  getOS(ua) {
    if (/Android/.test(ua)) return 'Android';
    if (/iPhone|iPad|iPod/.test(ua)) return 'iOS';
    if (/Windows/.test(ua)) return 'Windows';
    if (/Mac OS X/.test(ua)) return 'macOS';
    if (/Linux/.test(ua)) return 'Linux';
    return 'Unknown';
  },

  getModel(ua) {
    // Try to pull a model from UA (Tecno, Infinix, SM-xxx, iPhone, etc.)
    const m = ua.match(/\(([^)]+)\)/);
    if (!m) return null;
    const inner = m[1];
    // Common Android device model markers
    const markers = ['TECNO', 'Infinix', 'SM-', 'Redmi', 'iPhone', 'Pixel', 'Itel', 'Nokia'];
    for (const mark of markers) {
      const idx = inner.indexOf(mark);
      if (idx >= 0) return inner.substr(idx).split(';')[0].trim();
    }
    return null;
  },

  async track() {
    const d = this.detect();
    if (!CF.jwt) return; // only send when logged in
    try {
      await API.post('/api/device', d);
    } catch (e) {
      console.warn('[CF] Device tracking failed', e);
    }
  }
};

/* ============================================================================
   PART 5 — PROJECTS
   New project prompt → prototype → pay → build → poll progress → download.
   ============================================================================ */

const Projects = {
  filesCount: 100,
  lastPrototype: null,

  wireNewProject() {
    const slider = $('#npFiles');
    const sliderVal = $('#npFilesVal');
    const prompt = $('#npPrompt');
    const protoBtn = $('#npPrototypeBtn');
    const payBtn = $('#npPayBtn');
    const moreBtn = $('#projMoreBtn');

    if (slider) {
      slider.addEventListener('input', () => {
        this.filesCount = Number(slider.value);
        if (sliderVal) sliderVal.textContent = this.filesCount;
        Pricing.updateNewProject();
      });
    }

    if (protoBtn) protoBtn.addEventListener('click', () => this.requestPrototype());

    if (payBtn) payBtn.addEventListener('click', () => Payments.startNewProjectPayment());

    if (moreBtn) moreBtn.addEventListener('click', () => Payments.continueForMoreFiles());

    // Hero prompt "See Prototype" button → jump to new-project with prompt filled
    const heroBtn = $('#heroPrototypeBtn');
    const heroInput = $('#heroPrompt');
    if (heroBtn && heroInput) {
      heroBtn.addEventListener('click', () => {
        const v = heroInput.value.trim();
        if (!v) { toast('Type what you want first', 'info'); heroInput.focus(); return; }
        const np = $('#npPrompt');
        if (np) np.value = v;
        location.hash = '#new-project';
      });
    }
  },

  async requestPrototype() {
    const prompt = ($('#npPrompt')?.value || '').trim();
    const lang = $('#npLang')?.value || 'html-css-js';
    if (!prompt) { toast('Please type what website you want', 'info'); return; }

    const btn = $('#npPrototypeBtn');
    btn.disabled = true;
    btn.innerHTML = 'Building prototype…';
    const placeholder = $('#npPrototypePlaceholder');
    const frame = $('#npPrototypeFrame');
    if (placeholder) placeholder.textContent = 'Building prototype — 10 seconds…';
    if (frame) frame.style.display = 'none';
    $('#npPrototypeWrap').style.display = 'block';

    try {
      const res = await API.post('/api/prototype', { prompt, language: lang });
      if (!res || !res.files) throw new Error('No prototype returned');

      // res.files = [{ name, content }]
      this.lastPrototype = res.files;

      // Render the home page file inside the iframe
      const html = res.files.find(f => /home|index/i.test(f.name)) || res.files[0];
      if (frame && html) {
        frame.srcdoc = html.content;
        frame.style.display = 'block';
        if (placeholder) placeholder.style.display = 'none';
      }

      // Enable Pay & Build
      const payBtn = $('#npPayBtn');
      if (payBtn) payBtn.disabled = false;

      toast('Prototype ready — click Pay & Build', 'success', 5000);
    } catch (e) {
      console.error('[CF] Prototype failed', e);
      toast('Prototype failed: ' + (e.message || 'try again'), 'error', 7000);
      if (placeholder) placeholder.textContent = 'Prototype failed — try again';
    } finally {
      btn.disabled = false;
      btn.textContent = 'See Free Prototype';
    }
  },

  async loadDashboard() {
    if (!CF.user) {
      location.hash = '#login';
      return;
    }
    const list = $('#projectList');
    const welcome = $('#dashWelcome');
    if (welcome) welcome.textContent = 'Welcome ' + (CF.user.name || CF.user.gmail);

    list.innerHTML = `<div class="card text-center" style="padding:40px"><p class="muted">Loading your projects...</p><div class="spinner mt-16" style="border-top-color:var(--gold)"></div></div>`;

    try {
      const res = await API.get('/api/projects');
      const projects = res.projects || [];

      if (!projects.length) {
        list.innerHTML = `<div class="card text-center" style="padding:40px"><p class="muted">No projects yet.</p><a href="#new-project" class="btn btn-gold mt-16">Start your first project</a></div>`;
        return;
      }

      list.innerHTML = '';
      projects.forEach(p => list.appendChild(this.cardFor(p)));

      // Apply current filter
      this.applyDashboardFilter();
    } catch (e) {
      list.innerHTML = `<div class="card text-center" style="padding:40px"><p class="red">Failed to load: ${escapeHtml(e.message)}</p><button class="btn btn-ghost mt-16" onclick="Projects.loadDashboard()">Retry</button></div>`;
    }
  },

  cardFor(p) {
    const pct = Math.max(0, Math.min(100, Number(p.progress) || 0));
    const statusClass = `status-${(p.status || 'queued').toLowerCase()}`;
    const card = el('div', { class: 'project-item', dataset: { status: p.status || 'queued', id: p.id } });
    card.innerHTML = `
      <div class="row">
        <div class="name">${escapeHtml(p.name || p.prompt?.slice(0, 50) || 'Project')}</div>
        <span class="status-pill ${statusClass}">${escapeHtml((p.status || 'queued').toUpperCase())}</span>
      </div>
      <div class="row">
        <span class="muted">${p.files_requested || 0} files · ${fmtNaira(p.price_paid)}</span>
        <span class="muted">${fmtDate(p.created_at)}</span>
      </div>
      <div class="progress"><div class="bar" style="width:${pct}%"></div></div>
      <div class="row">
        <span class="muted">${pct}%</span>
        <div class="flex gap-8">
          <button class="btn btn-ghost btn-sm" data-action="view">View</button>
          ${p.status === 'done' ? '<button class="btn btn-green btn-sm" data-action="download">Download</button>' : ''}
          <button class="btn btn-ghost btn-sm" data-action="share">Share</button>
        </div>
      </div>
    `;

    card.querySelector('[data-action="view"]').addEventListener('click', () => {
      CF.currentProject = p;
      location.hash = '#project';
    });
    card.querySelector('[data-action="share"]')?.addEventListener('click', () => this.shareToWhatsApp(p));
    card.querySelector('[data-action="download"]')?.addEventListener('click', () => this.downloadProject(p));

    return card;
  },

  applyDashboardFilter() {
    const q = ($('#dashSearch')?.value || '').toLowerCase();
    const filter = $('#dashFilters .chip.active')?.dataset.filter || 'all';
    $$('#projectList .project-item').forEach(item => {
      const name = item.querySelector('.name')?.textContent?.toLowerCase() || '';
      const status = item.dataset.status || '';
      const okSearch = !q || name.includes(q);
      const okFilter = filter === 'all'
        || (filter === 'done' && status === 'done')
        || (filter === 'failed' && status === 'failed')
        || (filter === 'building' && ['queued','building','cleaning','testing'].includes(status));
      item.style.display = (okSearch && okFilter) ? '' : 'none';
    });
  },

  async loadProjectView(p) {
    if (!p) return;
    $('#projName').textContent = p.name || p.prompt?.slice(0, 40) || 'Project';
    $('#projMeta').textContent = `${p.files_requested || 0} files · ${fmtNaira(p.price_paid)} · ${fmtDate(p.created_at)}`;

    const bar = $('#projProgressBar');
    const txt = $('#projProgressText');
    const statusEl = $('#projStatus');
    const statusText = $('#projStatusText');
    const log = $('#projLog');
    const filesWrap = $('#projFiles');
    const dl = $('#projDownloadBtn');
    const more = $('#projMoreBtn');

    const pct = Number(p.progress) || 0;
    if (bar) { bar.style.width = pct + '%'; bar.textContent = pct + '%'; }
    if (txt) txt.textContent = pct + '%';
    if (statusEl) {
      statusEl.textContent = (p.status || 'queued').toUpperCase();
      statusEl.className = 'status-pill status-' + (p.status || 'queued').toLowerCase();
    }
    if (statusText) statusText.textContent = this.statusText(p.status);
    if (dl) { dl.disabled = p.status !== 'done'; }
    if (more) more.style.display = p.status === 'done' ? '' : 'none';

    // Log box
    if (log) log.innerHTML = '';
    if (p.log && Array.isArray(p.log)) {
      p.log.forEach(line => this.appendLog(line.text, line.type));
    } else if (p.status === 'done') {
      this.appendLog('Project ready — download ZIP');
    }

    // Files list
    if (filesWrap) {
      filesWrap.innerHTML = '';
      const n = p.files_requested || 0;
      for (let i = 1; i <= Math.min(n, 120); i++) {
        const item = el('div', { class: 'file-item' + (pct === 100 ? ' done' : '') });
        item.innerHTML = (pct === 100 ? '<span class="check">✓</span> ' : '') + `file-${i}.html`;
        filesWrap.appendChild(item);
      }
      if (n > 120) {
        filesWrap.appendChild(el('div', { class: 'file-item muted' }, `+ ${n - 120} more`));
      }
    }

    // Download button wiring
    if (dl) {
      dl.onclick = () => this.downloadProject(p);
    }

    // Share button
    const shareBtn = $('#projShareBtn');
    if (shareBtn) shareBtn.onclick = () => this.shareToWhatsApp(p);

    // Start polling only if project is not done
    if (p.status !== 'done' && p.status !== 'failed' && p.status !== 'refunded') {
      this.startPolling(p.id);
    } else {
      this.stopPolling(p.id);
    }
  },

  statusText(status) {
    return ({
      queued: 'Waiting in queue…',
      building: 'Building your files…',
      cleaning: 'Auto-cleaning code…',
      testing: 'Running tests…',
      done: 'Ready to download',
      failed: 'Build failed — refund will follow',
      refunded: 'Refunded'
    })[status] || 'Processing…';
  },

  appendLog(text, type = '') {
    const log = $('#projLog');
    if (!log) return;
    const line = el('div', { class: 'line ' + (type || '') }, text);
    log.appendChild(line);
    log.scrollTop = log.scrollHeight;
  },

  startPolling(projectId) {
    if (CF.pollingTimers[projectId]) return;
    CF.pollingTimers[projectId] = setInterval(async () => {
      try {
        const res = await API.get('/api/project/' + projectId);
        if (res && res.project) {
          CF.currentProject = res.project;
          this.loadProjectView(res.project);
          if (res.project.status === 'done' || res.project.status === 'failed') {
            this.stopPolling(projectId);
            toast(`Project ${res.project.status}`, res.project.status === 'done' ? 'success' : 'error');
          }
        }
      } catch (e) {
        console.warn('[CF] Polling error', e);
      }
    }, 10000);
  },

  stopPolling(projectId) {
    if (CF.pollingTimers[projectId]) {
      clearInterval(CF.pollingTimers[projectId]);
      delete CF.pollingTimers[projectId];
    }
  },

  async downloadProject(p) {
    if (p.status !== 'done' || !p.zip_url) {
      toast('Project not ready yet', 'info');
      return;
    }
    try {
      // signed URL from FILE 3 — 24h
      window.open(p.zip_url, '_blank');
    } catch (e) {
      toast('Download failed: ' + e.message, 'error');
    }
  },

  shareToWhatsApp(p) {
    const url = `${location.origin}/#project?id=${p.id}`;
    const text = `Check my CodeForge AI project: ${p.name || 'Website'}\n${url}`;
    window.open('https://wa.me/?text=' + encodeURIComponent(text), '_blank');
  }
};

/* ============================================================================
   PART 6 — PAYMENTS
   Paystack inline + verify price with backend.
   ============================================================================ */

const Payments = {
  calculatePrice(files) {
    const perFile = Config.get('prices.per_file', 200);
    return files * perFile;
  },

  async startNewProjectPayment() {
    if (!CF.user) { toast('Please login first', 'info'); location.hash = '#login'; return; }
    if (!Projects.lastPrototype) { toast('Generate a prototype first', 'info'); return; }

    const prompt = ($('#npPrompt')?.value || '').trim();
    const lang = $('#npLang')?.value || 'html-css-js';
    const files = Projects.filesCount;
    const price = this.calculatePrice(files);

    // Ask backend to verify price and create a pending project + Paystack reference
    try {
      const init = await API.post('/api/project/init', {
        prompt, language: lang, files
      });
      if (!init || !init.reference) throw new Error('No reference from server');

      // Use Paystack public key from FILE 4
      const publicKey = Config.get('paystack_public_key');
      if (!publicKey) { toast('Paystack public key missing in config.json', 'error'); return; }

      // Paystack inline
      if (typeof PaystackPop === 'undefined') {
        toast('Paystack not loaded', 'error');
        return;
      }

      const handler = PaystackPop.setup({
        key: publicKey,
        email: CF.user.gmail,
        amount: Math.round(init.amount * 100), // kobo
        currency: 'NGN',
        ref: init.reference,
        metadata: {
          custom_fields: [
            { display_name: 'Project', variable_name: 'project', value: init.project_id },
            { display_name: 'Files', variable_name: 'files', value: String(files) }
          ]
        },
        callback: (response) => {
          // Paystack → callback → ask FILE 3 to verify
          this.verifyAndQueue(init.project_id, response.reference);
        },
        onClose: () => {
          toast('Payment cancelled', 'info');
        }
      });
      handler.openIframe();
    } catch (e) {
      console.error('[CF] Payment init failed', e);
      toast('Payment failed: ' + e.message, 'error');
    }
  },

  async verifyAndQueue(projectId, reference) {
    try {
      const res = await API.post('/api/paystack/verify', { project_id: projectId, reference });
      if (res && res.ok) {
        toast('Payment confirmed — building now', 'success');
        CF.currentProject = { id: projectId, name: 'Building…', status: 'queued', progress: 0 };
        location.hash = '#project';
        setTimeout(() => Projects.startPolling(projectId), 1000);
      } else {
        toast('Payment verification failed', 'error');
      }
    } catch (e) {
      toast('Verify failed: ' + e.message, 'error');
    }
  },

  async continueForMoreFiles() {
    if (!CF.currentProject) return;
    const extra = 100;
    const price = this.calculatePrice(extra);
    if (!confirm(`Add ${extra} more files for ${fmtNaira(price)}?`)) return;
    try {
      const init = await API.post('/api/project/continue', {
        project_id: CF.currentProject.id, extra_files: extra
      });
      if (!init || !init.reference) throw new Error('No reference');

      const publicKey = Config.get('paystack_public_key');
      const handler = PaystackPop.setup({
        key: publicKey,
        email: CF.user.gmail,
        amount: Math.round(init.amount * 100),
        currency: 'NGN',
        ref: init.reference,
        callback: (response) => {
          this.verifyAndQueue(CF.currentProject.id, response.reference);
        },
        onClose: () => toast('Cancelled', 'info')
      });
      handler.openIframe();
    } catch (e) {
      toast('Continue failed: ' + e.message, 'error');
    }
  }
};

/* ============================================================================
   PART 7 — ADMIN
   Only runs when the logged-in user is admin.
   ============================================================================ */

const Admin = {
  async load() {
    if (!CF.user || !CF.user.isAdmin) {
      $('#admin').innerHTML = `<div class="card text-center" style="padding:40px"><p class="red">Access Denied</p><p class="muted">You are not an admin.</p></div>`;
      return;
    }

    try {
      const overview = await API.get('/api/admin/overview');
      $('#admUsers').textContent = overview.users || 0;
      $('#admRevenue').textContent = fmtNaira(overview.revenue || 0);
      $('#admProjects').textContent = overview.projects || 0;
      $('#admFeedback').textContent = overview.feedback || 0;
    } catch (e) {
      console.warn('[CF] Admin overview failed', e);
    }

    // Wire tabs
    $$('#adminTabs .admin-tab').forEach(tab => {
      tab.onclick = () => {
        $$('#adminTabs .admin-tab').forEach(t => t.classList.remove('active'));
        tab.classList.add('active');
        $$('.admin-panel').forEach(p => p.classList.remove('active'));
        const panel = $(`.admin-panel[data-panel="${tab.dataset.tab}"]`);
        if (panel) panel.classList.add('active');
        this.loadTab(tab.dataset.tab);
      };
    });

    $('#admExportBtn').onclick = () => this.exportCSV();
    $('#admTestBtn').onclick = () => this.testConnections();
    $('#admMaintenanceBtn').onclick = () => this.toggleMaintenance();

    this.loadTab('users');
  },

  async loadTab(tab) {
    try {
      if (tab === 'users') {
        const res = await API.get('/api/admin/users');
        const rows = $('#admUsersRows');
        rows.innerHTML = '';
        (res.users || []).forEach(u => {
          rows.appendChild(el('tr', {}, [
            el('td', {}, u.gmail),
            el('td', {}, u.name || '—'),
            el('td', {}, u.phone || '—'),
            el('td', {}, String(u.projects_count || 0)),
            el('td', {}, fmtDate(u.created_at)),
            el('td', {}, u.is_blocked ? 'Blocked' : 'Active')
          ]));
        });
      } else if (tab === 'payments') {
        const res = await API.get('/api/admin/payments');
        const rows = $('#admPaymentsRows');
        rows.innerHTML = '';
        (res.payments || []).forEach(p => {
          rows.appendChild(el('tr', {}, [
            el('td', {}, p.paystack_ref || '—'),
            el('td', {}, p.user_gmail || '—'),
            el('td', {}, fmtNaira(p.amount)),
            el('td', {}, p.status),
            el('td', {}, fmtDate(p.created_at))
          ]));
        });
      } else if (tab === 'projects') {
        const res = await API.get('/api/admin/projects');
        const rows = $('#admProjectsRows');
        rows.innerHTML = '';
        (res.projects || []).forEach(p => {
          rows.appendChild(el('tr', {}, [
            el('td', {}, String(p.id).slice(0, 8)),
            el('td', {}, p.user_gmail || '—'),
            el('td', {}, String(p.files_requested || 0)),
            el('td', {}, p.status),
            el('td', {}, (p.progress || 0) + '%')
          ]));
        });
      } else if (tab === 'feedback') {
        const res = await API.get('/api/admin/feedback');
        const rows = $('#admFeedbackRows');
        rows.innerHTML = '';
        (res.feedback || []).forEach(f => {
          rows.appendChild(el('tr', {}, [
            el('td', {}, f.user_gmail || '—'),
            el('td', {}, f.type),
            el('td', {}, (f.message || '').slice(0, 60)),
            el('td', {}, f.status || 'new')
          ]));
        });
      } else if (tab === 'waitlist') {
        const res = await API.get('/api/admin/waitlist');
        const rows = $('#admWaitlistRows');
        rows.innerHTML = '';
        (res.waitlist || []).forEach(w => {
          rows.appendChild(el('tr', {}, [
            el('td', {}, w.gmail),
            el('td', {}, w.country),
            el('td', {}, fmtDate(w.created_at))
          ]));
        });
      } else if (tab === 'activity') {
        const res = await API.get('/api/admin/activity');
        const rows = $('#admActivityRows');
        rows.innerHTML = '';
        (res.activity || []).forEach(a => {
          rows.appendChild(el('tr', {}, [
            el('td', {}, fmtDate(a.created_at)),
            el('td', {}, a.user_gmail || '—'),
            el('td', {}, a.action),
            el('td', {}, JSON.stringify(a.details || {}).slice(0, 80))
          ]));
        });
      }
    } catch (e) {
      toast('Load failed: ' + e.message, 'error');
    }
  },

  exportCSV() {
    const url = API.base().replace(/\/$/, '') + '/api/admin/export?token=' + encodeURIComponent(CF.jwt || '');
    window.open(url, '_blank');
  },

  async testConnections() {
    try {
      const res = await API.get('/api/admin/test');
      toast(`Claude: ${res.claude ? '✅' : '❌'} · Paystack: ${res.paystack ? '✅' : '❌'} · Supabase: ${res.supabase ? '✅' : '❌'} · Resend: ${res.resend ? '✅' : '❌'}`, 'info', 8000);
    } catch (e) {
      toast('Test failed: ' + e.message, 'error');
    }
  },

  async toggleMaintenance() {
    try {
      const res = await API.post('/api/admin/maintenance', { toggle: true });
      toast('Maintenance: ' + (res.maintenance ? 'ON' : 'OFF'), 'info');
    } catch (e) {
      toast('Toggle failed: ' + e.message, 'error');
    }
  }
};

/* ============================================================================
   AUTH — Google + email/password
   ============================================================================ */

const Auth = {
  async googleLogin() {
    if (typeof google === 'undefined' || !google.accounts) {
      toast('Google library not loaded yet — try again in 2s', 'info');
      return;
    }
    const clientId = Config.get('google_client_id');
    if (!clientId) { toast('Google Client ID missing in config.json', 'error'); return; }

    google.accounts.id.initialize({
      client_id: clientId,
      callback: async (response) => {
        try {
          const res = await API.post('/api/auth/google', { credential: response.credential });
          if (res && res.jwt) {
            CF.jwt = res.jwt;
            CF.user = res.user;
            localStorage.setItem('cf.jwt', res.jwt);
            App.updateLoggedInUI();
            toast('Welcome ' + (res.user.name || res.user.gmail), 'success');
            location.hash = '#dashboard';
          }
        } catch (e) {
          toast('Login failed: ' + e.message, 'error');
        }
      }
    });
    google.accounts.id.prompt();
  },

  async emailLogin(email, password) {
    if (!email || !password) { toast('Enter email and password', 'info'); return; }
    try {
      const res = await API.post('/api/auth/login', { email, password });
      if (res && res.jwt) {
        CF.jwt = res.jwt;
        CF.user = res.user;
        localStorage.setItem('cf.jwt', res.jwt);
        App.updateLoggedInUI();
        toast('Welcome back', 'success');
        location.hash = '#dashboard';
      }
    } catch (e) {
      toast('Login failed: ' + e.message, 'error');
    }
  },

  logout() {
    CF.user = null;
    CF.jwt = null;
    try { localStorage.removeItem('cf.jwt'); } catch {}
    App.updateLoggedInUI();
    toast('Logged out', 'info');
    location.hash = '#home';
  }
};

/* ============================================================================
   PROFILE
   ============================================================================ */

const Profile = {
  async load() {
    if (!CF.user) { location.hash = '#login'; return; }
    $('#profileAvatar').textContent = (CF.user.gmail || '?')[0].toUpperCase();
    $('#profileGmail').textContent = CF.user.gmail;
    $('#profileJoined').textContent = 'Joined ' + fmtDate(CF.user.created_at);
    $('#profileName').value = CF.user.name || '';
    $('#profilePhone').value = CF.user.phone || '';
    $('#profileState').value = CF.user.state || '';

    // Load devices
    try {
      const res = await API.get('/api/devices');
      const list = $('#deviceList');
      list.innerHTML = '';
      (res.devices || []).forEach(d => {
        const div = el('div', { class: 'device-item' });
        div.innerHTML = `
          <div>
            <strong>${escapeHtml(d.model || 'Unknown device')}</strong><br/>
            <span class="muted">${escapeHtml(d.screen || '')} · ${escapeHtml(d.network || '')} · ${escapeHtml(d.browser || '')}</span>
          </div>
          <span class="muted">${fmtDate(d.last_seen)}</span>
        `;
        list.appendChild(div);
      });
      if (!list.children.length) list.innerHTML = '<p class="muted">No devices yet</p>';
    } catch (e) {
      console.warn('[CF] Devices failed', e);
    }
  },

  async save() {
    try {
      await API.post('/api/user/update', {
        name: $('#profileName').value,
        phone: $('#profilePhone').value,
        state: $('#profileState').value
      });
      toast('Profile saved', 'success');
    } catch (e) { toast('Save failed: ' + e.message, 'error'); }
  }
};

/* ============================================================================
   INVOICES
   ============================================================================ */

const Invoices = {
  async load() {
    if (!CF.user) { location.hash = '#login'; return; }
    try {
      const res = await API.get('/api/invoices');
      const list = res.invoices || [];
      const rows = $('#invoiceRows');
      rows.innerHTML = '';
      let total = 0;
      list.forEach(i => {
        total += Number(i.amount) || 0;
        rows.appendChild(el('tr', {}, [
          el('td', {}, '#' + String(i.id).slice(0, 8)),
          el('td', {}, fmtDate(i.created_at)),
          el('td', {}, i.project_name || '—'),
          el('td', {}, fmtNaira(i.amount)),
          el('td', {}, i.status),
          el('td', {}, [
            el('button', { class: 'btn btn-ghost btn-sm', onclick: () => this.downloadPDF(i.id) }, 'Download')
          ])
        ]));
      });
      if (!list.length) {
        rows.innerHTML = `<tr><td colspan="6" class="text-center muted" style="padding:24px">No invoices yet</td></tr>`;
      }
      $('#invTotal').textContent = fmtNaira(total);
      $('#invCount').textContent = list.length;
    } catch (e) { toast('Invoices failed: ' + e.message, 'error'); }
  },
  downloadPDF(id) {
    window.open(API.base().replace(/\/$/, '') + '/api/invoice/' + id + '/pdf?token=' + encodeURIComponent(CF.jwt || ''), '_blank');
  }
};

/* ============================================================================
   NOTIFICATIONS
   ============================================================================ */

const Notifications = {
  async load() {
    if (!CF.user) { location.hash = '#login'; return; }
    try {
      const res = await API.get('/api/notifications');
      const list = res.notifications || [];
      const wrap = $('#notifList');
      wrap.innerHTML = '';
      if (!list.length) {
        wrap.innerHTML = '<p class="muted text-center" style="padding:40px">No notifications</p>';
        return;
      }
      list.forEach(n => {
        const div = el('div', { class: 'notif-item' + (n.read ? '' : ' unread') });
        div.innerHTML = `
          <div class="icon">🔔</div>
          <div class="body">
            <div class="msg">${escapeHtml(n.message)}</div>
            <div class="time">${fmtDate(n.created_at)}</div>
          </div>
        `;
        wrap.appendChild(div);
      });
    } catch (e) { toast('Notifications failed: ' + e.message, 'error'); }
  }
};

/* ============================================================================
   EXAMPLES / PRICING / FAQ / FEEDBACK / WAITLIST — small renderers
   ============================================================================ */

const Examples = {
  render() {
    const wrap = $('#examplesGrid');
    if (!wrap) return;
    const list = Config.get('examples', []);
    if (!list.length) {
      wrap.innerHTML = '<p class="muted">Loading examples...</p>';
      return;
    }
    wrap.innerHTML = '';
    list.forEach(ex => {
      const card = el('div', { class: 'example-card', dataset: { category: ex.category || 'all' } });
      card.innerHTML = `
        <div class="thumb">${escapeHtml((ex.name || '?')[0].toUpperCase())}</div>
        <div class="body">
          <div class="name">${escapeHtml(ex.name)}</div>
          <div class="meta">${ex.files || 100} files · ${fmtNaira(ex.price || 20000)}</div>
          <button class="btn btn-gold btn-sm mt-8" data-use="${escapeHtml(ex.prompt || '')}">Use This</button>
        </div>
      `;
      card.querySelector('[data-use]').addEventListener('click', (e) => {
        const prompt = e.target.dataset.use;
        const np = $('#npPrompt');
        if (np) np.value = prompt;
        location.hash = '#new-project';
      });
      wrap.appendChild(card);
    });
  }
};

const Pricing = {
  fillAllPrices() {
    const p = Config.get('prices', { per_part: 5000, per_file: 200, full_project: 20000 });
    $$('[data-price="per_part"]').forEach(n => n.textContent = fmtNaira(p.per_part));
    $$('[data-price="per_file"]').forEach(n => n.innerHTML = fmtNaira(p.per_file) + '<span>/file</span>');
    $$('[data-price="full_project"]').forEach(n => n.textContent = fmtNaira(p.full_project));
  },

  render() { this.fillAllPrices(); },

  updateNewProject() {
    const perFile = Config.get('prices.per_file', 200);
    const files = Projects.filesCount;
    const total = perFile * files;
    const el1 = $('[data-price="total"]');
    const el2 = $('#npPriceFiles');
    if (el1) el1.textContent = fmtNaira(total);
    if (el2) el2.textContent = files;
  }
};

const FAQ = {
  render() {
    const wrap = $('#faqList');
    if (!wrap) return;
    const list = Config.get('faq', []);
    if (!list.length) return;
    wrap.innerHTML = '';
    list.forEach(item => {
      const div = el('div', { class: 'faq-item' });
      div.innerHTML = `
        <button class="faq-q">${escapeHtml(item.question)}</button>
        <div class="faq-a">${escapeHtml(item.answer)}</div>
      `;
      div.querySelector('.faq-q').addEventListener('click', () => div.classList.toggle('open'));
      wrap.appendChild(div);
    });
  }
};

const Feedback = {
  wire() {
    const openBtn = $('#fabFeedback');
    const closeBtn = $('#feedbackClose');
    const modal = $('#feedbackModal');
    const sendBtn = $('#modalFbSendBtn');
    const inlineBtn = $('#fbSendBtn');

    if (openBtn) openBtn.addEventListener('click', () => modal.classList.add('open'));
    if (closeBtn) closeBtn.addEventListener('click', () => modal.classList.remove('open'));
    if (modal) modal.addEventListener('click', (e) => { if (e.target === modal) modal.classList.remove('open'); });
    if (sendBtn) sendBtn.addEventListener('click', () => this.send('modal'));
    if (inlineBtn) inlineBtn.addEventListener('click', () => this.send('inline'));
  },

  async send(where) {
    const type = $(where === 'modal' ? '#modalFbType' : '#fbType')?.value || 'bug';
    const message = $(where === 'modal' ? '#modalFbMessage' : '#fbMessage')?.value?.trim() || '';
    if (!message) { toast('Please type your feedback', 'info'); return; }
    if (!CF.user) { toast('Please login first', 'info'); location.hash = '#login'; return; }

    try {
      await API.post('/api/feedback', {
        type, message,
        device: CF.device,
        project_id: CF.currentProject?.id || null
      });
      toast('Feedback sent — thank you', 'success');
      $('#feedbackModal').classList.remove('open');
      if (where === 'modal') $('#modalFbMessage').value = '';
      else $('#fbMessage').value = '';
    } catch (e) {
      toast('Feedback failed: ' + e.message, 'error');
    }
  }
};

const Waitlist = {
  async join() {
    const email = $('#waitEmail').value.trim();
    const country = $('#waitCountry').value;
    if (!email) { toast('Enter your email', 'info'); return; }
    try {
      await API.post('/api/waitlist', { email, country });
      toast('Joined! We will email you when we open', 'success', 6000);
      $('#waitEmail').value = '';
    } catch (e) { toast('Failed: ' + e.message, 'error'); }
  }
};

/* ============================================================================
   WIRE EVERYTHING ON LOAD
   ============================================================================ */

document.addEventListener('DOMContentLoaded', async () => {
  // Restore JWT before boot so /api/user works
  try { CF.jwt = localStorage.getItem('cf.jwt'); } catch {}

  await App.init();

  // Wire parts that need DOM
  Projects.wireNewProject();
  Feedback.wire();

  $('#loginSubmitBtn')?.addEventListener('click', () => {
    Auth.emailLogin($('#loginEmail').value.trim(), $('#loginPassword').value);
  });
  $('#googleLoginBtn')?.addEventListener('click', () => Auth.googleLogin());
  $('#profileSaveBtn')?.addEventListener('click', () => Profile.save());
  $('#profileLogoutBtn')?.addEventListener('click', () => Auth.logout());
  $('#waitJoinBtn')?.addEventListener('click', () => Waitlist.join());

  // Dashboard filters/search
  $('#dashSearch')?.addEventListener('input', () => Projects.applyDashboardFilter());
  $$('#dashFilters .chip').forEach(c => c.addEventListener('click', () => {
    $$('#dashFilters .chip').forEach(x => x.classList.remove('active'));
    c.classList.add('active');
    Projects.applyDashboardFilter();
  }));

  // Examples filter chips
  $$('#exampleFilters .chip').forEach(c => c.addEventListener('click', () => {
    $$('#exampleFilters .chip').forEach(x => x.classList.remove('active'));
    c.classList.add('active');
    const f = c.dataset.filter;
    $$('#examplesGrid .example-card').forEach(card => {
      card.style.display = (f === 'all' || card.dataset.category === f) ? '' : 'none';
    });
  }));

  // Mark-all-read
  $('#markAllReadBtn')?.addEventListener('click', async () => {
    try {
      await API.post('/api/notifications/read-all', {});
      Notifications.load();
      toast('All marked read', 'success');
    } catch (e) { toast('Failed: ' + e.message, 'error'); }
  });

  // Re-apply whatsapp link whenever we have user
  setInterval(() => App.applyWhatsAppLink(), 30000);
});
