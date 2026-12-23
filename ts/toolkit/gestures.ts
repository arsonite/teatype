/**
 * @license
 * Copyright (C) 2024-2026 Burak Günaydin
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, version 3 of the License.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

const EDGE_PX = 24;
const TAPPABLE = 'a, button, input, select, textarea, label, [role="button"]';

/**
 * Makes a page behave like an app on a phone: no pinch zoom, no double tap zoom, no swipe from the edge to go back.
 * Mobile Safari ignores `user-scalable=no`, so the gestures are stopped here. Returns the function that undoes it.
 */
const lockGestures = (): (() => void) => {
    const stop = (event: Event) => event.preventDefault();
    const onTouchStart = (event: TouchEvent) => {
        const touch = event.touches[0];
        // A finger that starts on the edge is the swipe back (or forward) of the browser, except on a control (the buttons of a rail sit there)
        const onEdge = touch && (touch.clientX < EDGE_PX || touch.clientX > window.innerWidth - EDGE_PX) && !(event.target instanceof Element && event.target.closest(TAPPABLE));
        if (event.touches.length > 1 || onEdge) {
            event.preventDefault();
        }
    };
    const onTouchMove = (event: TouchEvent) => event.touches.length > 1 && event.preventDefault();

    // The back button and the back swipe land on the page itself: the entry that was left is put back
    const holdHistory = () => window.history.pushState(null, '', window.location.href);
    holdHistory();

    const gestures = ['gesturestart', 'gesturechange', 'gestureend'];
    gestures.forEach((name) => document.addEventListener(name, stop, { passive: false }));
    document.addEventListener('touchstart', onTouchStart, { passive: false });
    document.addEventListener('touchmove', onTouchMove, { passive: false });
    window.addEventListener('popstate', holdHistory);

    return () => {
        gestures.forEach((name) => document.removeEventListener(name, stop));
        document.removeEventListener('touchstart', onTouchStart);
        document.removeEventListener('touchmove', onTouchMove);
        window.removeEventListener('popstate', holdHistory);
    };
};

const SWIPE_PX = 56;

/**
 * Calls `onSwipe` when a finger (or a held mouse button) starts on the left edge and is moved to the right. Returns the
 * function that undoes it.
 */
const edgeSwipe = (onSwipe: () => void): (() => void) => {
    let start: { x: number; y: number } | null = null;
    const begin = (x: number, y: number, target: EventTarget | null) => {
        start = x < EDGE_PX && !(target instanceof Element && target.closest(TAPPABLE)) ? { x, y } : null;
    };
    const move = (x: number, y: number) => {
        if (start && x - start.x > SWIPE_PX && x - start.x > Math.abs(y - start.y)) {
            start = null;
            onSwipe();
        }
    };
    const end = () => {
        start = null;
    };
    const onTouchStart = (event: TouchEvent) => begin(event.touches[0].clientX, event.touches[0].clientY, event.target);
    const onTouchMove = (event: TouchEvent) => move(event.touches[0].clientX, event.touches[0].clientY);
    const onMouseDown = (event: MouseEvent) => begin(event.clientX, event.clientY, event.target);
    const onMouseMove = (event: MouseEvent) => move(event.clientX, event.clientY);

    document.addEventListener('touchstart', onTouchStart, { passive: true });
    document.addEventListener('touchmove', onTouchMove, { passive: true });
    document.addEventListener('touchend', end);
    document.addEventListener('touchcancel', end);
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', end);

    return () => {
        document.removeEventListener('touchstart', onTouchStart);
        document.removeEventListener('touchmove', onTouchMove);
        document.removeEventListener('touchend', end);
        document.removeEventListener('touchcancel', end);
        document.removeEventListener('mousedown', onMouseDown);
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', end);
    };
};

/**
 * Calls `onSwipe` when a finger (or a held mouse button) is moved to the left, from anywhere on the page. Returns the
 * function that undoes it.
 */
const swipeLeft = (onSwipe: () => void): (() => void) => {
    let start: { x: number; y: number } | null = null;
    const begin = (x: number, y: number) => {
        start = { x, y };
    };
    const move = (x: number, y: number) => {
        if (start && start.x - x > SWIPE_PX && start.x - x > Math.abs(y - start.y) * 1.5) {
            start = null;
            onSwipe();
        }
    };
    const end = () => {
        start = null;
    };
    const onTouchStart = (event: TouchEvent) => begin(event.touches[0].clientX, event.touches[0].clientY);
    const onTouchMove = (event: TouchEvent) => move(event.touches[0].clientX, event.touches[0].clientY);

    document.addEventListener('touchstart', onTouchStart, { passive: true });
    document.addEventListener('touchmove', onTouchMove, { passive: true });
    document.addEventListener('touchend', end);
    document.addEventListener('touchcancel', end);

    return () => {
        document.removeEventListener('touchstart', onTouchStart);
        document.removeEventListener('touchmove', onTouchMove);
        document.removeEventListener('touchend', end);
        document.removeEventListener('touchcancel', end);
    };
};

/**
 * Keeps the page from being scrolled. Safari on iOS scrolls the document when the keyboard opens and, as a home
 * screen app, often leaves it shifted up afterwards: the top of the page hides behind the status bar and an empty
 * strip shows at the bottom. The app scrolls inside its own containers, so any scroll of the window is undone.
 * Returns the function that undoes it.
 */
const pinViewport = (): (() => void) => {
    const reset = () => {
        if (window.scrollX !== 0 || window.scrollY !== 0) {
            window.scrollTo(0, 0);
        }
    };
    // The keyboard animation moves the page for a while after the event
    const resetSoon = () => {
        reset();
        window.setTimeout(reset, 100);
        window.setTimeout(reset, 400);
    };
    const viewport = window.visualViewport;
    window.addEventListener('scroll', reset);
    window.addEventListener('focusout', resetSoon);
    window.addEventListener('orientationchange', resetSoon);
    viewport?.addEventListener('resize', resetSoon);

    return () => {
        window.removeEventListener('scroll', reset);
        window.removeEventListener('focusout', resetSoon);
        window.removeEventListener('orientationchange', resetSoon);
        viewport?.removeEventListener('resize', resetSoon);
    };
};

const FIELDS = 'input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), textarea, select, [contenteditable="true"]';

/** The nearest parent that scrolls, which is what has to move to bring a field into view (the page itself never scrolls) */
const scroller = (element: Element): HTMLElement | null => {
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        const { overflowY } = getComputedStyle(parent);
        if ((overflowY === 'auto' || overflowY === 'scroll') && parent.scrollHeight > parent.clientHeight) {
            return parent;
        }
    }
    return null;
};

/**
 * Keeps a field that is being typed in above the keyboard. Safari does not shrink the page for the keyboard, it covers
 * the bottom, so a field there stays hidden or the page jumps around trying to show it. The height the keyboard takes is
 * set as `--keyboard` on the root (add it to the bottom padding of what scrolls, and to what is fixed to the bottom) and
 * the container of the focused field is scrolled until the field is in the middle of what is left. Returns the function
 * that undoes it.
 */
const keepFocusVisible = (): (() => void) => {
    const viewport = window.visualViewport;
    if (!viewport) {
        return () => undefined;
    }
    let timer = 0;
    const measure = () => {
        // A pinch zoom shrinks the visual viewport too, and a few pixels are no keyboard
        const covered = viewport.scale <= 1.01 ? window.innerHeight - viewport.height - viewport.offsetTop : 0;
        document.documentElement.style.setProperty('--keyboard', `${covered > 120 ? Math.round(covered) : 0}px`);
    };
    const reveal = () => {
        const field = document.activeElement;
        if (!(field instanceof HTMLElement) || !field.matches(FIELDS)) {
            return;
        }
        measure();
        // The padding that makes room is in place after the next frame
        window.requestAnimationFrame(() => {
            const parent = scroller(field);
            if (!parent) {
                return;
            }
            const box = field.getBoundingClientRect();
            const edge = parent.getBoundingClientRect();
            const top = Math.max(edge.top, viewport.offsetTop);
            const bottom = Math.min(edge.bottom, viewport.offsetTop + viewport.height);
            const middle = (top + bottom) / 2;
            if (box.bottom > bottom - 16 || box.top < top + 16) {
                parent.scrollTo({ behavior: 'smooth', top: parent.scrollTop + (box.top + box.height / 2 - middle) });
            }
        });
    };
    const revealSoon = () => {
        window.clearTimeout(timer);
        reveal();
        // The keyboard going away leaves no focus, and it must not stay in --keyboard (the screen would stay short)
        measure();
        // The keyboard slides in for a while, the size is final after it
        timer = window.setTimeout(() => {
            reveal();
            measure();
        }, 350);
    };
    const onFocusOut = () => {
        window.clearTimeout(timer);
        timer = window.setTimeout(measure, 100);
    };

    measure();
    document.addEventListener('focusin', revealSoon);
    window.addEventListener('focusout', onFocusOut);
    viewport.addEventListener('resize', revealSoon);
    viewport.addEventListener('scroll', measure);

    return () => {
        window.clearTimeout(timer);
        document.removeEventListener('focusin', revealSoon);
        window.removeEventListener('focusout', onFocusOut);
        viewport.removeEventListener('resize', revealSoon);
        viewport.removeEventListener('scroll', measure);
    };
};

export { edgeSwipe, keepFocusVisible, lockGestures, pinViewport, swipeLeft };
