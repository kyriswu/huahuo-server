import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {createSearchViewport} from '../../shared-ui/asset-graph/search-viewport.js';

describe('search viewport',()=>{
  let win, viewport, host, released, controller;

  beforeEach(()=>{
    vi.useFakeTimers();
    win=Object.assign(new globalThis.EventTarget(),{innerWidth:390,innerHeight:840});
    viewport=Object.assign(new globalThis.EventTarget(),{height:840,offsetTop:0});
    win.visualViewport=viewport;
    host={
      ownerDocument:{defaultView:win},
      getBoundingClientRect:()=>({height:766}),
      style:{height:'',removeProperty(name){this[name]='';}},
    };
    released=vi.fn();
    controller=createSearchViewport(host,released);
  });

  afterEach(()=>{
    controller.destroy();
    vi.useRealTimers();
  });

  function resize(height, visible=height) {
    win.innerHeight=height;
    viewport.height=visible;
    win.dispatchEvent(new globalThis.Event('resize'));
    viewport.dispatchEvent(new globalThis.Event('resize'));
  }

  it('holds the same canvas layout throughout Android keyboard dismissal',()=>{
    controller.begin();
    expect(host.style.height).toBe('766px');
    resize(500);
    controller.end();
    vi.advanceTimersByTime(120);
    expect(controller.holding).toBe(true);
    expect(released).not.toHaveBeenCalled();
    resize(660);
    vi.advanceTimersByTime(120);
    resize(834);
    vi.advanceTimersByTime(30);
    resize(840);
    vi.advanceTimersByTime(63);
    expect(controller.holding).toBe(true);
    vi.advanceTimersByTime(1);
    expect(controller.holding).toBe(false);
    expect(host.style.height).toBe('');
    expect(released).toHaveBeenCalledOnce();
  });

  it('waits for the visual viewport when the layout viewport stays full sized',()=>{
    controller.begin();
    resize(840,440);
    controller.end();
    vi.advanceTimersByTime(200);
    expect(controller.holding).toBe(true);
    resize(840);
    viewport.offsetTop=60;
    viewport.dispatchEvent(new globalThis.Event('scroll'));
    vi.advanceTimersByTime(100);
    expect(controller.holding).toBe(true);
    viewport.offsetTop=0;
    viewport.dispatchEvent(new globalThis.Event('scroll'));
    vi.advanceTimersByTime(64);
    expect(released).toHaveBeenCalledOnce();
  });

  it('uses the live App window height without pinning the layout or double-counting the keyboard',()=>{
    controller.setVisibleHeight(840);
    controller.begin();
    expect(host.style.height).toBe('');
    controller.setVisibleHeight(480);
    expect(controller.visibleHeight).toBe(480);
    resize(840,440);
    expect(controller.visibleHeight).toBe(440);
    controller.end();
    vi.advanceTimersByTime(150);
    expect(controller.holding).toBe(true);
    controller.setVisibleHeight(840);
    vi.advanceTimersByTime(64);
    expect(controller.holding).toBe(true);
    resize(840);
    vi.advanceTimersByTime(64);
    expect(released).toHaveBeenCalledTimes(1);
  });

  it('uses the resized window after a change in width, height or orientation while the keyboard is open',()=>{
    controller.setVisibleHeight(840);
    controller.begin();
    controller.setVisibleHeight(500);
    win.innerWidth=840;
    resize(390);
    controller.setVisibleHeight(155);
    expect(controller.visibleHeight).toBe(155);
    expect(host.style.height).toBe('');
    controller.end();
    vi.advanceTimersByTime(200);
    expect(controller.holding).toBe(true);
    win.innerWidth=320;
    resize(480);
    controller.setVisibleHeight(480);
    vi.advanceTimersByTime(64);
    expect(controller.holding).toBe(false);
    expect(released).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending release when reopening search during keyboard dismissal',()=>{
    controller.begin();
    resize(480);
    controller.end();
    resize(840);
    vi.advanceTimersByTime(30);
    controller.begin();
    resize(520);
    vi.advanceTimersByTime(1000);
    expect(controller.holding).toBe(true);
    expect(host.style.height).toBe('766px');
    expect(released).not.toHaveBeenCalled();
    controller.end();
    resize(840);
    vi.advanceTimersByTime(64);
    expect(released).toHaveBeenCalledOnce();
  });

  it('returns promptly without a soft keyboard and bounds the old-WebView fallback',()=>{
    controller.begin();
    controller.end();
    vi.advanceTimersByTime(64);
    expect(released).toHaveBeenCalledTimes(1);
    controller.begin();
    resize(500);
    controller.end();
    vi.advanceTimersByTime(849);
    expect(controller.holding).toBe(true);
    vi.advanceTimersByTime(1);
    expect(released).toHaveBeenCalledTimes(2);
  });

  it('unpins on rotation and completely cancels dismissal on destroy',()=>{
    controller.begin();
    win.innerWidth=700;
    resize(400);
    expect(host.style.height).toBe('');
    controller.end();
    controller.destroy();
    vi.advanceTimersByTime(1000);
    expect(controller.holding).toBe(false);
    expect(released).not.toHaveBeenCalled();
  });
});
