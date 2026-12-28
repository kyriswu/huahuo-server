import './style.css';
import { coverArt } from '../home/cover.js';
import { vector } from '../home/symbols.js';
import logo from '../home/img/chatmark.png';
import lake from '../home/img/lake.png';
import cats from '../home/img/tabby.jpg';
import bubbles from '../home/img/bubbles.png';
import ios from '../home/img/ios.png';
import android from '../home/img/android.png';
import badge from '../home/img/beian.png';

const { document, ResizeObserver } = globalThis;

function icon(name) {
  return `<svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${vector[name]}</svg>`;
}

const wave = [6, 12, 19, 11, 23, 30, 16, 9, 18, 12, 22, 14, 7, 15, 9, 5];
document.body.innerHTML = `
  <main class="download-main">
    <section class="download-intro" aria-labelledby="download-title">
      <h1 id="download-title" aria-label="下载无限花火 App">
        <span>无限花火</span>
        <svg aria-hidden="true" viewBox="0 0 100 90" class="sunlight">
          <defs>
            <linearGradient id="light" x1=".45" y1="0" x2=".58" y2="1">
              <stop stop-color="#ffdf75"/><stop offset="1" stop-color="#ff8c29"/>
            </linearGradient>
            <path id="spark" d="M34 3Q37-3 40 5C45 28 47 30 68 35Q74 38 68 41C46 46 45 49 39 70Q36 76 33 69C28 48 25 45 5 41Q-2 38 5 35C26 30 28 26 34 3Z"/>
          </defs>
          <g fill="url(#light)"><use href="#spark"/><use href="#spark" transform="translate(66 51)scale(.45)"/></g>
        </svg>
      </h1>
      <p class="slogan">让一闪而过的灵感，变成下一条作品</p>
      <div class="platforms">
        <a class="ios" href="https://apps.apple.com/cn/app/id6842810541" target="_blank" rel="noopener noreferrer" aria-label="iOS 下载，前往 App Store">
          <img src="${ios}" width="164" height="164" alt="iOS 下载二维码">
          <span>${icon('Apple')}iOS 下载</span>
        </a>
        <a class="android" href="https://f.devtool.uk/s/otNrQ69H71Jo" rel="noreferrer" aria-label="安卓下载，测试版">
          <img src="${android}" width="164" height="164" alt="安卓下载二维码">
          <span>${icon('Android')}安卓下载<small>测试版</small></span>
        </a>
      </div>
      <p class="desktop-status">${icon('Desktop')}电脑端开发中</p>
    </section>

    <div class="keepsakes" aria-hidden="true">
      <div class="orbit"></div>
      <div class="orbit outer"></div>
      <img class="glass-mark" src="${logo}" alt="" fetchpriority="high">
      <div class="snap scenery"><img src="${lake}" alt=""></div>
      <div class="snap tabby"><img src="${cats}" alt=""></div>
      <img class="chat" src="${bubbles}" alt="">
      <div class="sound">
        ${icon('Mic')}
        <svg viewBox="0 0 82 32" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round">
          ${wave.map((height, i) => `<path d="M${3 + 5*i} ${16 - height/2}v${height}"/>`).join('')}
        </svg>
        00:08
      </div>
      <i class="bead amber"></i><i class="bead pearl"></i><i class="bead cherry"></i>
    </div>
  </main>

  <footer>
    <div class="resources">
      <a href="/">花火官网 ${icon('External')}</a>
      <a href="/terms">用户协议</a>
      <a href="/privacy">隐私政策</a>
    </div>
    <div class="registration">
      <span>© ${new Date().getFullYear()} 无限花火</span>
      <a href="https://beian.miit.gov.cn/" target="_blank" rel="noopener noreferrer">浙ICP备2026082464号-2</a>
      <a href="https://beian.mps.gov.cn/#/query/webSearch?code=33010902005538" target="_blank" rel="noopener noreferrer">
        <img src="${badge}" alt="" width="16" height="16">浙公网安备33010902005538号
      </a>
    </div>
  </footer>`;

// Reuse just the homepage's still background. The links need no scroll or gesture.
coverArt.choose('glow');
function paintBackground() {
  const { clientWidth: width, offsetHeight: height } = document.body;
  const canvas = coverArt.getTexture(width, height, globalThis.devicePixelRatio, width <= 760);
  if (!canvas.isConnected) {
    canvas.setAttribute('aria-hidden', 'true');
    document.body.prepend(canvas);
  }
}
paintBackground();
new ResizeObserver(paintBackground).observe(document.body);
