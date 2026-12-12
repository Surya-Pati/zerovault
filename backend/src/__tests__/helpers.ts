import request from 'supertest';
import app from '../app';

export async function getCsrfForSession(sessionCookie?: string) {
  const req = request(app).get('/api/auth/csrf-token');
  if (sessionCookie) {
    req.set('Cookie', [sessionCookie]);
  }
  const res = await req;
  const token = res.body.csrfToken;
  const rawCookies = res.headers['set-cookie'];
  const cookies: string[] = Array.isArray(rawCookies)
    ? rawCookies
    : typeof rawCookies === 'string'
    ? [rawCookies]
    : [];
  const csrfCookie = cookies.find((c: string) => c.startsWith('x-csrf-token=')) || '';
  return { token, csrfCookie };
}
