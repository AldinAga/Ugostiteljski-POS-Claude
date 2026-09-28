import { NextRequest, NextResponse } from 'next/server';
import { PROXY_IDENTITY_HEADER } from '@/utils/sessionAuth';

export function middleware(request: NextRequest) {
  // `internal/` is cloud-worker's server-to-server job trigger; no browser
  // caller exists, so it never leaves this proxy.
  if (/(?:^|\/)(?:central|internal)(?:\/|$)/i.test(request.nextUrl.pathname)) {
    return new NextResponse(null, { status: 404 });
  }

  const identity = process.env.PROXY_IDENTITY_ADMIN_WEB;
  if (!identity) return new NextResponse(null, { status: 503 });

  const headers = new Headers(request.headers);
  headers.delete(PROXY_IDENTITY_HEADER);
  headers.set(PROXY_IDENTITY_HEADER, identity);
  return NextResponse.next({ request: { headers } });
}

export const config = {
  matcher: '/api/backend/:path*',
};
