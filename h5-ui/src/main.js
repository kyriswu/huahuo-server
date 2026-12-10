import privacy from './privacy.html?raw';
import terms from './terms.html?raw';

const { location, document } = globalThis;
const pages = { '/privacy': privacy, '/terms': terms };
const page = pages[location.pathname.replace(/\/$/, '')];
if (page) {
  const main = document.querySelector('main');
  main.className = 'policy';
  main.innerHTML = page;
  document.title = main.querySelector('h1').textContent;
  document.getElementById(location.hash.slice(1))?.scrollIntoView();
}
