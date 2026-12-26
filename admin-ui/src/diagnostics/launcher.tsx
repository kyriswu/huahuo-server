import { useRef, useState, type CSSProperties, type PointerEvent, type RefObject } from 'react';
import { Icon } from '../icons';

export type DockPosition = { edge: 'left' | 'right'; ratio: number };
const storageKey = 'huahuo.diagnostics.dock.v1';
const initialPosition: DockPosition = { edge: 'right', ratio: 0.94 };
const clamp = (value: number) => Math.min(1, Math.max(0, value));

export function readDiagnosticsDock(): DockPosition {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
    if ((value?.edge === 'left' || value?.edge === 'right') && Number.isFinite(value.ratio))
      return { edge: value.edge, ratio: clamp(value.ratio) };
  } catch {
    /* Storage may be unavailable. */
  }
  return initialPosition;
}

export function rememberDiagnosticsDock(position: DockPosition) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(position));
  } catch {
    /* Position remains usable in this page. */
  }
}

interface Props {
  buttonRef: RefObject<HTMLButtonElement | null>;
  position: DockPosition;
  onPositionChange: (position: DockPosition) => void;
  onOpen: () => void;
}

interface Gesture {
  id: number;
  x: number;
  y: number;
  offset: number;
  moved: boolean;
}

export function DiagnosticsLauncher({ buttonRef, position, onPositionChange, onOpen }: Props) {
  const rail = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const suppressClick = useRef(false);
  const [preview, setPreview] = useState<DockPosition>();
  const dock = preview ?? position;

  function pointerPosition(event: PointerEvent<HTMLButtonElement>, offset: number): DockPosition {
    const bounds = rail.current!.getBoundingClientRect();
    const available = Math.max(1, bounds.height - event.currentTarget.offsetHeight);
    return {
      edge: event.clientX < bounds.left + bounds.width / 2 ? 'left' : 'right',
      ratio: clamp((event.clientY - bounds.top - offset) / available),
    };
  }

  function cancelDrag() {
    gesture.current = null;
    setPreview(undefined);
  }

  return (
    <div className="diagnostics-rail" ref={rail}>
      <button
        ref={buttonRef}
        type="button"
        className={'diagnostics-launcher' + (preview ? ' is-moving' : '')}
        data-edge={dock.edge}
        style={{ '--diagnostics-position': dock.ratio } as CSSProperties}
        aria-label="排障助手"
        aria-expanded={false}
        aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight"
        title="排障助手，拖动调整位置"
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return;
          suppressClick.current = false;
          gesture.current = {
            id: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            offset: event.clientY - event.currentTarget.getBoundingClientRect().top,
            moved: false,
          };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          const active = gesture.current;
          if (!active || active.id !== event.pointerId) return;
          if (!active.moved && Math.hypot(event.clientX - active.x, event.clientY - active.y) < 6) return;
          active.moved = true;
          setPreview(pointerPosition(event, active.offset));
        }}
        onPointerUp={(event) => {
          const active = gesture.current;
          if (!active || active.id !== event.pointerId) return;
          if (active.moved) {
            suppressClick.current = true;
            onPositionChange(pointerPosition(event, active.offset));
          }
          cancelDrag();
        }}
        onPointerCancel={cancelDrag}
        onLostPointerCapture={cancelDrag}
        onClick={(event) => {
          if (suppressClick.current && event.detail !== 0) {
            suppressClick.current = false;
            return;
          }
          onOpen();
        }}
        onKeyDown={(event) => {
          let next: DockPosition;
          switch (event.key) {
            case 'ArrowLeft':
              next = { ...position, edge: 'left' };
              break;
            case 'ArrowRight':
              next = { ...position, edge: 'right' };
              break;
            case 'ArrowUp':
              next = { ...position, ratio: clamp(position.ratio - 0.08) };
              break;
            case 'ArrowDown':
              next = { ...position, ratio: clamp(position.ratio + 0.08) };
              break;
            default:
              return;
          }
          event.preventDefault();
          onPositionChange(next);
        }}
      >
        <Icon name="chat" size={21} />
      </button>
    </div>
  );
}
