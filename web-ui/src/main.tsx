import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import logo from '../../h5-ui/src/brand-logo.png';
import { Guide, pages } from './Guide';
import './style.css';

const page = window.location.pathname === '/services' ? '/services' : '/';
document.title = pages[page] + ' · 花火开发指南';

function App() {
  return <>
    <header>
      <a href="/" className="brand"><img src={logo} alt="" width="42" height="42" />花火</a>
    </header>
    <div className="layout">
      <nav aria-label="开发指南">
        <strong>开发指南</strong>
        {Object.entries(pages).map(([href, label]) =>
          <a key={href} href={href} aria-current={href === page ? 'page' : undefined}>{label}</a>)}
      </nav>
      <main>
        <h1>{pages[page]}</h1>
        <Guide page={page} />
      </main>
    </div>
  </>;
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
