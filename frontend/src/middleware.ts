import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

interface JwtHeader {
  alg?: string;
}

interface JwtPayload {
  userId?: string;
  role?: "RESEARCHER" | "BUYER" | "ADMIN";
  exp?: number;
}

function decodeBase64Url(str: string): Uint8Array {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function verifySessionJwt(token: string): Promise<JwtPayload | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;

  const secret = process.env.JWT_SECRET;
  if (!secret || typeof crypto === "undefined" || !crypto.subtle) {
    return null;
  }

  try {
    const header = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[0]))) as JwtHeader;
    if (header.alg !== "HS256") return null;

    const payloadJson = new TextDecoder().decode(decodeBase64Url(parts[1]));
    const payload = JSON.parse(payloadJson) as JwtPayload;
    if (!payload.userId || !payload.role || typeof payload.exp !== "number") return null;
    if (Date.now() >= payload.exp * 1000) return null;

    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );
    const signingInput = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const sigBytes = decodeBase64Url(parts[2]);
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      sigBytes as BufferSource,
      signingInput as BufferSource
    );
    if (!valid) return null;

    return payload;
  } catch {
    return null;
  }
}

export async function middleware(request: NextRequest) {
  const sessionToken = request.cookies.get("session")?.value;
  const { pathname } = request.nextUrl;
  const isAuthRoute = pathname === "/login" || pathname === "/register";

  const verifiedPayload = sessionToken ? await verifySessionJwt(sessionToken) : null;

  if (!verifiedPayload) {
    if (!isAuthRoute) {
      return NextResponse.redirect(new URL("/login", request.url));
    }
    return NextResponse.next();
  }

  if (isAuthRoute) {
    return NextResponse.redirect(new URL("/", request.url));
  }

  if (pathname.startsWith("/admin") && verifiedPayload.role !== "ADMIN") {
    return NextResponse.redirect(new URL("/listings", request.url));
  }
  if (pathname.startsWith("/submit") && verifiedPayload.role === "BUYER") {
    return NextResponse.redirect(new URL("/listings", request.url));
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    "/((?!api|_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|woff|woff2|ico)$).*)",
  ],
};
