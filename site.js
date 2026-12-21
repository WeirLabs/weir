/* 官网：双语切换、导航、安装复制与发布片播放。 */
(() => {
  const { $, $$ } = WeirTL;
  const film = $("#film-v");
  const filmError = $("#film-error");
  const chapters = $$("#chapters button");
  const copyButtons = $$("button[data-copy]");
  const copyStatus = $("#copy-status");
  const copyTimers = new WeakMap();
  const supported = (value) => value === "zh" || value === "en";
  let saved;
  try { saved = localStorage.getItem("weir.lang"); } catch (_) { /* Storage can be unavailable in private or embedded browsing. */ }
  let lang = supported(saved) ? saved : (/^zh/i.test(navigator.language) ? "zh" : "en");
  const queryLang = new URLSearchParams(location.search).get("lang");
  if (supported(queryLang)) lang = queryLang;

  function syncFilm() {
    const playing = !film.paused && !film.ended;
    let current = 0;
    chapters.forEach((button, i) => { if (film.currentTime >= Number(button.dataset.t) - 0.05) current = i; });
    chapters.forEach((button, i) => button.classList.toggle("on", playing && i === current));
  }

  function applyLang(value) {
    if (!supported(value)) return;
    lang = value;
    const dictionary = I18N[lang];
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
    $$("[data-i]").forEach((node) => { const text = dictionary[node.dataset.i]; if (text !== undefined) node.textContent = text; });
    $$("[data-i-aria]").forEach((node) => { const text = dictionary[node.dataset.iAria]; if (text !== undefined) node.setAttribute("aria-label", text); });
    $$(".lang button").forEach((button) => {
      const active = button.dataset.lang === lang;
      button.classList.toggle("on", active);
      button.setAttribute("aria-pressed", String(active));
    });
    copyButtons.forEach((button) => clearTimeout(copyTimers.get(button)));
    copyStatus.textContent = "";
    try { localStorage.setItem("weir.lang", lang); } catch (_) { /* Storage is optional. */ }
    document.title = dictionary["meta.title"];
    const description = dictionary["meta.description"];
    document.querySelector('meta[name="description"]')?.setAttribute("content", description);
    document.querySelector('meta[property="og:title"]')?.setAttribute("content", document.title);
    document.querySelector('meta[property="og:description"]')?.setAttribute("content", description);
    if (film) {
      const source = lang === "en" ? "assets/weir-launch-en.mp4" : "assets/weir-launch.mp4";
      film.poster = lang === "en" ? "assets/poster.jpg" : "assets/poster-zh.jpg";
      if (film.getAttribute("src") !== source) {
        filmError.hidden = true;
        film.pause();
        film.setAttribute("src", source);
        syncFilm();
      }
    }
  }
  $$(".lang button").forEach((button) => button.addEventListener("click", () => applyLang(button.dataset.lang)));
  applyLang(lang);
  document.documentElement.classList.add('enhanced');

  /* —— 安装命令 —— */
  copyButtons.forEach((button) => button.addEventListener("click", async () => {
    const command = document.getElementById(button.dataset.copy);
    if (!command || button.getAttribute('aria-busy') === 'true') return;
    clearTimeout(copyTimers.get(button));
    button.setAttribute('aria-busy', 'true');
    copyStatus.textContent = '';
    let copied = false;
    try {
      await navigator.clipboard.writeText(command.textContent.trim());
      copied = true;
    } catch (_) {
      // Keep the command selectable so manual copying works without clipboard permission.
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(command);
      selection?.removeAllRanges();
      selection?.addRange(range);
    } finally {
      button.removeAttribute('aria-busy');
    }
    const dictionary = I18N[lang];
    const message = dictionary[copied ? 'copy.done' : 'copy.failed'];
    button.textContent = copied ? message : dictionary.copy;
    copyStatus.textContent = message;
    copyTimers.set(button, setTimeout(() => {
      button.textContent = I18N[lang].copy;
    }, 2400));
  }));

  /* —— 品牌 —— */
  WeirLogo.mount();
  // Flow lines pass behind the mark; only the fluid inside it is animated.
  const currents = $('#currents');
  for (let n = -24; n <= 24; n++) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    const angle = n * 0.11;
    const rise = 190 * Math.sin(angle);
    const start = 320 + 8 * n;
    const peak = 314 + 5 * n - rise;
    const end = 320 + 7 * n - 94 * Math.cos(angle);
    path.setAttribute('d', `M-180 ${start} C90 ${start - 320} 155 ${peak + 104} 362 ${peak} S655 ${end + 145} 1020 ${end - 180}`);
    path.setAttribute('stroke-opacity', String(0.18 + 0.5 * Math.cos(angle / 2)));
    currents.append(path);
  }
  // The shared renderer also serves exported films; website scheduling lives here.
  (() => {
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    let reduce = motion.matches, frame = 0, failed = false;
    let visibility, resize;
    const started = performance.now();
    let views = [];
    const fallback = () => {
      failed = true;
      cancelAnimationFrame(frame);
      frame = 0;
      visibility?.disconnect();
      resize?.disconnect();
      $$("[data-fluid]").forEach((element) => {
        $(".fluid-canvas", element)?.remove();
        element.style.background = "linear-gradient(145deg, #182a25 10%, #a9c496 48%, #f1e9c4 65%, #1b292b 90%)";
      });
    };
    const render = (time = 4) => {
      if (failed) return;
      try { WeirFluid.renderAll(time); } catch (_) { fallback(); }
    };
    const schedule = () => {
      const active = !failed && !reduce && !document.hidden && views.some((view) => view.visible);
      if (active && !frame) frame = requestAnimationFrame(loop);
      else if (!active && frame) { cancelAnimationFrame(frame); frame = 0; }
    };
    const loop = (now) => {
      frame = 0;
      if (!reduce && !document.hidden) render(4 + (now - started) / 1000);
      schedule();
    };
    try {
      views = WeirFluid.mount();
      // Paint before visibility observation so reduced-motion always has a first frame.
      render(4);
      if (failed || !views.length) return;
      if ("IntersectionObserver" in window) {
        visibility = new IntersectionObserver((entries) => {
          entries.forEach((entry) => {
            const view = views.find((item) => item.el === entry.target);
            if (view) view.visible = entry.isIntersecting;
          });
          if (reduce && !document.hidden) render(4);
          schedule();
        }, { rootMargin: "160px" });
        views.forEach((view) => { view.visible = false; visibility.observe(view.el); });
      }
      if ("ResizeObserver" in window) {
        resize = new ResizeObserver(() => { if (!document.hidden) render(reduce ? 4 : 4 + (performance.now() - started) / 1000); });
        views.forEach((view) => resize.observe(view.el));
      } else window.addEventListener("resize", () => { if (!document.hidden) render(4); });
      motion.addEventListener("change", (event) => {
        reduce = event.matches;
        if (reduce && !document.hidden) render(4);
        schedule();
      });
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden && reduce) render(4);
        schedule();
      });
      schedule();
    } catch (_) { fallback(); }
  })();

  /* —— 移动导航 —— */
  const bar = $(".bar"), menuToggle = $("#menu-toggle"), nav = $("#site-nav");
  const setMenu = (open) => {
    bar?.classList.toggle("menu-open", open);
    menuToggle?.setAttribute("aria-expanded", String(open));
  };
  menuToggle.addEventListener('click', () => {
    const open = menuToggle.getAttribute('aria-expanded') !== 'true';
    setMenu(open);
    if (open) $('a', nav).focus();
  });
  nav.addEventListener('click', (event) => {
    const link = event.target.closest('a[href^="#"]');
    if (!link) return;
    setMenu(false);
    const target = $(link.hash);
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
  });
  document.addEventListener('pointerdown', event => { if (!bar.contains(event.target)) setMenu(false); });
  document.addEventListener('focusin', event => { if (!bar.contains(event.target)) setMenu(false); });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && menuToggle?.getAttribute("aria-expanded") === "true") {
      setMenu(false);
      menuToggle.focus();
    }
  });
  const desktop = matchMedia("(min-width: 781px)");
  desktop.addEventListener("change", (event) => { if (event.matches) setMenu(false); });

  /* —— 导航高亮 —— */
  const links = $$('.bar nav a[href^="#"]');
  if ("IntersectionObserver" in window) {
    const visible = new Set();
    const observer = new IntersectionObserver(entries => {
      for (const { target, isIntersecting } of entries) {
        if (isIntersecting) visible.add('#' + target.id);
        else visible.delete('#' + target.id);
      }
      const current = links.find(link => visible.has(link.hash));
      for (const link of links) {
        if (link === current) link.setAttribute('aria-current', 'location');
        else link.removeAttribute('aria-current');
      }
    }, { rootMargin: '-80px 0px -65% 0px' });
    links.forEach(link => observer.observe($(link.hash)));
  }

  /* The native player works without JS. Chapters are an optional enhancement. */
  film.addEventListener('error', () => { filmError.hidden = false; });
  film.addEventListener('playing', () => { filmError.hidden = true; syncFilm(); });
  for (const event of ['timeupdate', 'pause', 'ended', 'emptied']) film.addEventListener(event, syncFilm);
  chapters.forEach(button => button.addEventListener('click', async () => {
    const source = film.getAttribute('src');
    film.currentTime = Number(button.dataset.t);
    film.scrollIntoView({ block: 'nearest' });
    try {
      await film.play();
    } catch (error) {
      if (error.name !== 'AbortError' && source === film.getAttribute('src')) filmError.hidden = false;
    }
  }));
})();
