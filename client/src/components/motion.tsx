import { AnimatePresence, motion } from 'motion/react';
import { useLocation } from 'react-router';
import type { ReactNode } from 'react';

/** Shared cinematic easing (matches the CSS cubic-bezier used across the app). */
export const EASE = [0.22, 0.7, 0.25, 1] as const;

/**
 * Route-level crossfade — opacity only (no transform), so it never composites/
 * reflows the full page subtree mid-navigation (which janks on large/4K screens
 * and over heavy pages like the profile). Short + GPU-cheap.
 */
export function PageTransition({ children }: { children: ReactNode }) {
  const location = useLocation();
  return (
    <AnimatePresence mode="wait" initial={false}>
      <motion.div
        key={location.pathname}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.16, ease: EASE }}
      >
        {children}
      </motion.div>
    </AnimatePresence>
  );
}
