'use client';

import React, { useEffect, useId, useState } from 'react';

const focusRing = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-signal';

// Section links for phone widths, where the inline nav links are hidden.
export default function MobileNav({ links = [] }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  return (
    <div className="md:hidden">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={open ? 'Close menu' : 'Open menu'}
        onClick={() => setOpen((v) => !v)}
        className={`flex size-9 items-center justify-center rounded-full border border-line text-paper transition-colors hover:border-paper ${focusRing}`}
      >
        <svg className="size-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
          {open ? (
            <path strokeLinecap="round" strokeWidth={2} d="M6 6l12 12M18 6L6 18" />
          ) : (
            <path strokeLinecap="round" strokeWidth={2} d="M4 7h16M4 12h16M4 17h16" />
          )}
        </svg>
      </button>

      {open && (
        <div id={panelId} className="absolute inset-x-0 top-16 border-b border-line bg-ink/95 px-4 pb-5 pt-2 backdrop-blur">
          <ul className="divide-y divide-line">
            {links.map((link) => (
              <li key={link.href}>
                <a
                  href={link.href}
                  onClick={(e) => {
                    // Scroll straight away instead of waiting for the menu to unmount.
                    const target = document.querySelector(link.href);
                    if (target) {
                      e.preventDefault();
                      const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
                      target.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
                      window.history.replaceState(null, '', link.href);
                    }
                    setOpen(false);
                  }}
                  className={`flex items-center justify-between py-3.5 text-base text-paper ${focusRing}`}
                >
                  {link.label}
                  <span aria-hidden="true" className="text-muted">→</span>
                </a>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
