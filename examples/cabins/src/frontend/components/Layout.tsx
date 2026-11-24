import { Footer, FooterColumn } from '@devmoods/ui';
import { type ReactNode } from 'react';
import { Link, Outlet, ScrollRestoration } from 'react-router';

import { LogoMark } from './Logo.js';
import { SiteHeader, SkipLink } from './SiteHeader.js';

import { VerifyEmailBanner } from '../auth/VerifyEmailBanner.js';

export function Layout({ children = <Outlet /> }: { children?: ReactNode }) {
  return (
    <>
      <SkipLink />
      <SiteHeader />
      <main id="main" className="site-main">
        <VerifyEmailBanner />
        {children}
      </main>
      <div className="site-footer">
        <Footer
          brand={
            <span className="logo">
              <LogoMark /> <span>Varde</span>
            </span>
          }
          description="Cabins in the Norwegian mountains."
          bottom={<span>An example app for express-extras</span>}
        >
          <FooterColumn title="Stay">
            <Link to="/cabins">All cabins</Link>
            <Link to="/bookings">My stays</Link>
          </FooterColumn>
          <FooterColumn title="Varde">
            <Link to="/membership">Membership</Link>
            <a href="/api/v1/docs">API</a>
          </FooterColumn>
        </Footer>
      </div>
      <ScrollRestoration />
    </>
  );
}
