import './help.css';
import helpHtml from './help.html?raw';
import helpLogoUrl from './brand-logo.png';
import supportQrUrl from './support-qr.png';

const { document, window, location, requestAnimationFrame, setTimeout, clearTimeout, navigator } = globalThis;

export function renderHelpPage() {
  document.documentElement.classList.add('help-page');
  document.body.className = 'help-page';
  document.body.id = 'top';
  document.title = '无限花火 App 使用说明';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', '#ffffff');

  document.body.innerHTML = helpHtml;
  const logoImg = document.querySelector('img[data-help-logo]');
  if (logoImg) logoImg.src = helpLogoUrl;
  const supportQrImg = document.querySelector('img[data-support-qr]');
  if (supportQrImg) supportQrImg.src = supportQrUrl;

  // 1. Clone desktop TOC into mobile drawer
  const desktopToc = document.getElementById('desktopTocBody');
  const mobileToc = document.getElementById('mobileTocBody');
  mobileToc.innerHTML = desktopToc.innerHTML;

  // 2. Mobile drawer controls
  const openBtn = document.getElementById('openDrawerBtn');
  const closeBtn = document.getElementById('closeDrawerBtn');
  const drawer = document.getElementById('mobileDrawer');
  const backdrop = document.getElementById('drawerBackdrop');

  function setDrawer(open) {
    drawer.classList.toggle('open', open);
    backdrop.classList.toggle('open', open);
    drawer.setAttribute('aria-hidden', String(!open));
    backdrop.setAttribute('aria-hidden', String(!open));
    openBtn.setAttribute('aria-expanded', String(open));
    document.body.style.overflow = open ? 'hidden' : '';
  }
  openBtn.addEventListener('click', () => setDrawer(true));
  closeBtn.addEventListener('click', () => setDrawer(false));
  backdrop.addEventListener('click', () => setDrawer(false));
  mobileToc.addEventListener('click', (e) => {
    if (e.target.closest('a')) setDrawer(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && drawer.classList.contains('open')) setDrawer(false);
  });

  // 3. Reading progress, back-to-top, and scroll-spy TOC
  const progressBar = document.getElementById('progressBar');
  const backTopBtn = document.getElementById('backTopBtn');
  const sections = [...document.querySelectorAll('section.doc-section')];
  const tocLinks = [...document.querySelectorAll('.toc-list a')];
  let activeId = '';

  function onScroll() {
    const doc = document.documentElement;
    const maxScroll = Math.max(1, doc.scrollHeight - window.innerHeight);
    const pct = Math.min(100, Math.max(0, (window.scrollY / maxScroll) * 100));
    progressBar.style.width = pct.toFixed(1) + '%';
    backTopBtn.classList.toggle('visible', window.scrollY > 420);

    const threshold = 96;
    let current = sections[0];
    for (const sec of sections) {
      if (sec.getBoundingClientRect().top > threshold) break;
      current = sec;
    }
    if (window.innerHeight + window.scrollY >= doc.scrollHeight - 4) {
      current = sections[sections.length - 1];
    }
    if (current && current.id !== activeId) {
      activeId = current.id;
      for (const link of tocLinks) {
        if (link.getAttribute('href') === '#' + activeId) {
          link.setAttribute('aria-current', 'location');
        } else {
          link.removeAttribute('aria-current');
        }
      }
    }
  }
  let rafQueued = false;
  function scheduleScroll() {
    if (rafQueued) return;
    rafQueued = true;
    requestAnimationFrame(() => { rafQueued = false; onScroll(); });
  }
  window.addEventListener('scroll', scheduleScroll, { passive: true });
  window.addEventListener('resize', scheduleScroll);
  onScroll();

  backTopBtn.addEventListener('click', () => {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  // 4. FAQ Category Filter
  const faqChips = [...document.querySelectorAll('.faq-chip')];
  const faqItems = [...document.querySelectorAll('.faq-item')];
  faqChips.forEach((chip) => {
    chip.addEventListener('click', () => {
      faqChips.forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      const cat = chip.dataset.faqCat;
      faqItems.forEach((item) => {
        const match = cat === 'all' || item.dataset.cat === cat;
        item.classList.toggle('hidden', !match);
      });
    });
  });

  // 5. Instant Client-Side Search across Sections + FAQs
  const searchInput = document.getElementById('searchInput');
  const searchClear = document.getElementById('searchClear');
  const searchResults = document.getElementById('searchResults');
  const focusSearchBtn = document.getElementById('focusSearchBtn');

  focusSearchBtn.addEventListener('click', () => {
    window.scrollTo({ top: 0, behavior: 'smooth' });
    setTimeout(() => searchInput.focus(), 220);
  });

  const index = [];
  sections.forEach((sec) => {
    if (sec.id === 'faq') return;
    const title = sec.dataset.sectionTitle || sec.querySelector('h2')?.textContent?.trim() || '';
    const text = sec.textContent.replace(/\s+/g, ' ').trim();
    index.push({ type: '章节', title, text, target: '#' + sec.id, isFaq: false });
  });
  faqItems.forEach((item) => {
    const sum = item.querySelector('summary');
    const cat = sum.querySelector('.faq-cat-pill')?.textContent?.trim() || 'FAQ';
    const title = sum.textContent.replace(cat, '').trim();
    const ans = item.querySelector('.faq-ans')?.textContent?.replace(/\s+/g, ' ').trim() || '';
    index.push({ type: 'FAQ · ' + cat, title, text: title + ' ' + ans, target: '#' + item.id, isFaq: true, el: item });
  });

  function escHtml(s) {
    return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function highlight(str, kw) {
    const safe = escHtml(str);
    const re = new RegExp('(' + kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'gi');
    return safe.replace(re, '<mark>$1</mark>');
  }
  function makeSnippet(text, kw) {
    const lower = text.toLowerCase();
    const pos = lower.indexOf(kw.toLowerCase());
    if (pos === -1) return text.slice(0, 68) + (text.length > 68 ? '…' : '');
    const start = Math.max(0, pos - 20);
    const end = Math.min(text.length, pos + kw.length + 46);
    return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
  }

  let currentHits = [];
  function runSearch() {
    const kw = searchInput.value.trim();
    searchClear.classList.toggle('visible', kw.length > 0);
    if (!kw) {
      currentHits = [];
      searchResults.classList.remove('open');
      searchResults.innerHTML = '';
      return;
    }
    const lower = kw.toLowerCase();
    const hits = index
      .filter((item) => item.title.toLowerCase().includes(lower) || item.text.toLowerCase().includes(lower))
      .sort((a, b) => {
        const aTitle = a.title.toLowerCase().includes(lower) ? 1 : 0;
        const bTitle = b.title.toLowerCase().includes(lower) ? 1 : 0;
        return bTitle - aTitle;
      })
      .slice(0, 10);

    if (!hits.length) {
      currentHits = [];
      searchResults.innerHTML = '<div class="search-empty">没有找到与「' + escHtml(kw) + '」相关的内容，试试换个关键词，如“录音卡”“声纹”“配图”“缓存”。</div>';
      searchResults.classList.add('open');
      return;
    }
    currentHits = hits;
    searchResults.innerHTML = hits.map((h, i) => (
      '<a class="search-result-item" href="' + h.target + '" data-hit-idx="' + i + '">' +
        '<span class="search-result-cat">' + escHtml(h.type) + '</span>' +
        '<span class="search-result-title">' + highlight(h.title, kw) + '</span>' +
        '<span class="search-result-snippet">' + highlight(makeSnippet(h.text, kw), kw) + '</span>' +
      '</a>'
    )).join('');
    searchResults.classList.add('open');
  }

  searchInput.addEventListener('input', runSearch);
  searchClear.addEventListener('click', () => {
    searchInput.value = '';
    runSearch();
    searchInput.focus();
  });
  searchResults.addEventListener('click', (e) => {
    const a = e.target.closest('a.search-result-item');
    if (!a) return;
    const hit = currentHits[Number(a.dataset.hitIdx)];
    if (hit && hit.isFaq && hit.el) {
      faqChips.forEach((c) => c.classList.toggle('active', c.dataset.faqCat === 'all'));
      faqItems.forEach((it) => it.classList.remove('hidden'));
      hit.el.open = true;
    }
    searchResults.classList.remove('open');
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.search-wrap')) searchResults.classList.remove('open');
  });

  // 6. Copy Support Email with Toast
  const copyBtn = document.getElementById('copyEmailBtn');
  const toast = document.getElementById('toast');
  let toastTimer;
  function showToast(msg) {
    toast.textContent = msg;
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('show'), 2200);
  }
  copyBtn.addEventListener('click', async () => {
    const email = 'hangzhoukyx@126.com';
    try {
      await navigator.clipboard.writeText(email);
      showToast('已复制客服邮箱：' + email);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = email;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      showToast('已复制客服邮箱：' + email);
    }
  });

  if (location.hash) {
    document.getElementById(location.hash.slice(1))?.scrollIntoView();
  }
}
