import { type ReactNode } from 'react';

import { Logo } from './Logo.js';

interface SiteHeaderProps {
  links?: ReactNode;
  action?: ReactNode;
}

/** Compact brand and navigation row for ResponsiveMobileAppLayout. */
export function SiteHeader({ links, action }: SiteHeaderProps) {
  return (
    <header className="site-header">
      <div className="site-header-inner">
        <Logo />
        <div className="site-header-controls">
          {links && <nav className="site-header-links">{links}</nav>}
          {action && <div className="site-header-action">{action}</div>}
        </div>
      </div>
    </header>
  );
}
