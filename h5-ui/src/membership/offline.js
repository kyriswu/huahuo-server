// Only the downloaded HTML embeds the resources. The hosted demo keeps its strict CSP.
import source from './page.js?raw';
import styles from './page.css?raw';
import logo from '../demo-logo.png';

export async function embedAssets(doc) {
  const response = await globalThis.fetch(logo);
  if (!response.ok) throw new Error('Logo download failed');
  const blob = await response.blob();
  const logoData = await new Promise((resolve, reject) => {
    const reader = new globalThis.FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  const { ownerDocument } = doc;
  const style = ownerDocument.createElement('style');
  style.textContent = styles;
  doc.querySelectorAll('link[rel="stylesheet"], link[rel="modulepreload"], script[type="module"]').forEach(el => el.remove());
  doc.querySelector('head').append(style);
  doc.querySelector('.brand img').src = logoData;
  const script = ownerDocument.createElement('script');
  script.textContent = source;
  doc.querySelector('body').append(script);
}
