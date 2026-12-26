import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Icon } from './icons';

interface TabItem<Key extends string> {
  key: Key;
  label: ReactNode;
}

export function TabStrip<Key extends string>({ items, value, onChange, label, controls, disabled = false, sticky = true }: {
  items: readonly TabItem<Key>[];
  value: Key;
  onChange: (key: Key) => void;
  label: string;
  controls?: string;
  disabled?: boolean;
  sticky?: boolean;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });

  useEffect(() => {
    const track = scroller.current;
    if (!track) return;
    const measure = () => {
      const left = track.scrollLeft > 1;
      const right = track.scrollLeft + track.clientWidth < track.scrollWidth - 1;
      setEdges(previous => previous.left === left && previous.right === right ? previous : { left, right });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(track);
    if (track.firstElementChild) observer.observe(track.firstElementChild);
    track.addEventListener('scroll', measure, { passive: true });
    measure();
    return () => {
      observer.disconnect();
      track.removeEventListener('scroll', measure);
    };
  }, [items.length]);

  useEffect(() => {
    const track = scroller.current;
    const selected = track?.querySelector<HTMLButtonElement>('[aria-selected="true"]');
    if (!track || !selected) return;
    const trackBox = track.getBoundingClientRect();
    const tabBox = selected.getBoundingClientRect();
    track.scrollLeft += tabBox.left + tabBox.width / 2 - trackBox.left - trackBox.width / 2;
  }, [value]);

  function choose(key: Key) {
    if (key === value || disabled) return;
    onChange(key);
  }

  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const count = items.length;
    const step = event.key === 'ArrowRight' ? (index + 1) % count
      : event.key === 'ArrowLeft' ? (index + count - 1) % count
        : event.key === 'Home' ? 0 : event.key === 'End' ? count - 1 : null;
    if (step === null) return;
    event.preventDefault();
    const target = scroller.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[step];
    target?.focus();
  }

  return <div className={sticky ? 'section-tabs section-tabs-sticky' : 'section-tabs'}
    data-scroll-left={edges.left} data-scroll-right={edges.right}>
    <div ref={scroller} className="section-tabs-scroll">
      <div className="section-tabs-items" role="tablist" aria-label={label}>
        {items.map(({ key, label: itemLabel }, index) => (
          <button key={key} type="button" role="tab" disabled={disabled} aria-selected={value === key}
            aria-controls={controls} tabIndex={value === key ? 0 : -1}
            onKeyDown={event => navigate(event, index)} onClick={() => choose(key)}>
            <span>{itemLabel}</span>
          </button>
        ))}
      </div>
    </div>
    {edges.left && <button className="section-tabs-arrow section-tabs-prev" type="button" aria-label="向左滚动"
      onClick={() => scroller.current?.scrollBy({ left: -224 })}><Icon name="left" size={16} /></button>}
    {edges.right && <button className="section-tabs-arrow section-tabs-next" type="button" aria-label="向右滚动"
      onClick={() => scroller.current?.scrollBy({ left: 224 })}><Icon name="right" size={16} /></button>}
  </div>;
}
