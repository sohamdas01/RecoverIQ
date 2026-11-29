'use client';

import React, { useCallback, useEffect, useReducer, useRef, useSyncExternalStore } from 'react';
import Link from 'next/link';
import Sidebar from '@/components/Sidebar';
import AuthGuard from '@/components/AuthGuard';
import {
  DRAWER_EXIT_FALLBACK_MS,
  SIDEBAR_ID,
  drawerPhase,
  drawerState,
  focusAfterModalChange,
  focusFirstIn,
  focusablesIn,
  isDesktopViewport,
  isDrawerCloseKey,
  isDrawerExitEnd,
  subscribeDesktopViewport,
  tabTrapTarget,
} from '@/lib/drawer';

const desktopOnClient = () => isDesktopViewport(window);
// Server render: assume desktop, so nothing is inert before hydration (CSS keeps the closed
// mobile drawer hidden until then).
const desktopOnServer = () => true;

export default function DashboardLayout({ children }) {
  const [phase, dispatch] = useReducer(drawerPhase, 'closed');
  const desktop = useSyncExternalStore(subscribeDesktopViewport, desktopOnClient, desktopOnServer);
  const isSidebarOpen = phase === 'open';

  // The viewport grew to desktop while the drawer was open or closing: it is now the permanent
  // sidebar, so drop the drawer state (no modal, inert page or shield). Adjusted during render.
  if (desktop && phase !== 'closed') dispatch({ type: 'desktop' });

  const { modal, closing, backgroundInert } = drawerState({ phase, desktop });

  const menuButtonRef = useRef(null);
  const modalRef = useRef(false);
  const closedByUserRef = useRef(false);

  // Every way of closing the drawer (Escape, its close button, a link, the backdrop) goes through
  // here; focus returns to the menu button once the page behind is no longer inert.
  const closeSidebar = useCallback(() => {
    if (modalRef.current) closedByUserRef.current = true;
    dispatch({ type: 'close' }); // no-op if already closing or closed
  }, []);

  // Exit animation: the shield stays until the slide ends (or the fallback timer, if no
  // transitionend arrives), then pointer input reaches the page again.
  useEffect(() => {
    if (!closing) return undefined;
    const panel = document.getElementById(SIDEBAR_ID);
    const onEnd = (e) => {
      if (isDrawerExitEnd(e, panel)) dispatch({ type: 'exited' });
    };
    panel?.addEventListener('transitionend', onEnd);
    const timer = setTimeout(() => dispatch({ type: 'exited' }), DRAWER_EXIT_FALLBACK_MS);
    return () => {
      panel?.removeEventListener('transitionend', onEnd);
      clearTimeout(timer);
    };
  }, [closing]);

  // Modal drawer: focus moves to its first control, Tab / Shift+Tab wrap inside it, Escape closes
  // it. On close (after this render made the page interactive again) focus goes to the menu button.
  useEffect(() => {
    modalRef.current = modal;
    const target = focusAfterModalChange({ modal, closedByUser: closedByUserRef.current });
    closedByUserRef.current = false;
    if (target === 'trigger') menuButtonRef.current?.focus();
    if (target !== 'drawer') return undefined;

    const drawer = document.getElementById(SIDEBAR_ID);
    focusFirstIn(drawer);
    const onKey = (e) => {
      if (isDrawerCloseKey(e)) {
        closeSidebar();
        return;
      }
      const next = tabTrapTarget(e, focusablesIn(drawer), document.activeElement);
      if (next) {
        e.preventDefault();
        next.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [modal, closeSidebar]);

  return (
    <AuthGuard>
      <div className="flex min-h-screen bg-ink font-sans text-paper selection:bg-signal selection:text-ink">
        <Sidebar phase={phase} desktop={desktop} onClose={closeSidebar} />

        {/* Inert while the mobile drawer is open: no focus, clicks or screen-reader access behind it. */}

        <div inert={backgroundInert} className="flex min-w-0 flex-1 flex-col lg:pl-64">
          <div className="sticky top-0 z-30 flex h-14 items-center justify-between border-b border-line bg-ink/90 px-4 backdrop-blur lg:hidden">
            <Link href="/" className="font-display text-xl tracking-tight">RecoverIQ</Link>
            <button
              ref={menuButtonRef}
              type="button"
              onClick={() => dispatch({ type: 'open' })}
              aria-label="Open navigation"
              aria-expanded={isSidebarOpen}
              aria-controls={SIDEBAR_ID}
              className="rounded-lg p-2 text-muted hover:text-paper focus-visible:outline-2 focus-visible:outline-signal"
            >
              <svg className="size-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
              </svg>
            </button>
          </div>

          <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-8 sm:px-8 sm:py-10">{children}</main>
        </div>
      </div>
    </AuthGuard>
  );
}
