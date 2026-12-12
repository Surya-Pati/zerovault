import { test, expect } from '@playwright/test';

// ────────────────────────────────────────────
// 1. Landing / Login Page – renders correctly
// ────────────────────────────────────────────
test.describe('Login Page', () => {
  test('renders the Authenticate Protocol Session card', async ({ page }) => {
    const errors: string[] = [];
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });

    await page.goto('/login');
    await page.waitForLoadState('networkidle');

    // Core heading
    await expect(page.getByText('Authenticate Protocol Session')).toBeVisible();

    // Web3 connect CTA
    await expect(page.getByRole('button', { name: /Connect & Sign in with Ethereum/i })).toBeVisible();

    // Registration link
    const initLink = page.locator('a[href="/register"]');
    await expect(initLink).toBeVisible();

    console.log('[Login] Console errors:', errors.length ? errors : 'None');
  });

  test('shows MetaMask error when wallet not present', async ({ page }) => {
    await page.goto('/login');
    await page.waitForLoadState('networkidle');

    // Click the connect button (no MetaMask injected in Playwright)
    await page.getByRole('button', { name: /Connect & Sign in with Ethereum/i }).click();

    // Should show an error about missing wallet
    await expect(page.getByText(/wallet not detected/i)).toBeVisible({ timeout: 5000 });
  });
});

// ────────────────────────────────────────────
// 2. Register Page – renders correctly
// ────────────────────────────────────────────
test.describe('Register Page', () => {
  test('renders the Provision Protocol Identity card with role selection', async ({ page }) => {
    const errors: string[] = [];
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });

    await page.goto('/register');
    await page.waitForLoadState('networkidle');

    // Core heading
    await expect(page.getByText('Provision Protocol Identity')).toBeVisible();

    // Role buttons
    await expect(page.getByRole('button', { name: /Institutional Buyer/i })).toBeVisible();
    await expect(page.getByRole('button', { name: /Security Researcher/i })).toBeVisible();

    // Login link
    const loginLink = page.locator('a[href="/login"]');
    await expect(loginLink).toBeVisible();

    console.log('[Register] Console errors:', errors.length ? errors : 'None');
  });

  test('role selection toggles active state', async ({ page }) => {
    await page.goto('/register');
    await page.waitForLoadState('networkidle');

    // Click BUYER
    const buyerBtn = page.getByRole('button', { name: /Institutional Buyer/i });
    await buyerBtn.click();
    await expect(buyerBtn).toHaveClass(/border-\[#2563EB\]/);

    // Click RESEARCHER
    const researcherBtn = page.getByRole('button', { name: /Security Researcher/i });
    await researcherBtn.click();
    await expect(researcherBtn).toHaveClass(/border-\[#2563EB\]/);
  });
});

// ────────────────────────────────────────────
// 3. Auth Guards – protected routes redirect
// ────────────────────────────────────────────
test.describe('Auth Guards (Unauthenticated)', () => {
  test('/listings redirects to /login', async ({ page }) => {
    await page.goto('/listings');
    await page.waitForURL('**/login');
    await expect(page.getByText('Authenticate Protocol Session')).toBeVisible();
  });

  test('/submit redirects to /login', async ({ page }) => {
    await page.goto('/submit');
    await page.waitForURL('**/login');
    await expect(page.getByText('Authenticate Protocol Session')).toBeVisible();
  });

  test('/admin redirects to /login', async ({ page }) => {
    await page.goto('/admin');
    await page.waitForURL('**/login');
    await expect(page.getByText('Authenticate Protocol Session')).toBeVisible();
  });
});

// ────────────────────────────────────────────
// 4. Backend API – health checks
// ────────────────────────────────────────────
test.describe('Backend API Health', () => {
  test('GET /api/listings returns 200 from backend', async ({ request }) => {
    const res = await request.get('http://localhost:3001/api/listings');
    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(body).toHaveProperty('listings');
    console.log(`[API] Listings count: ${body.listings.length}`);
  });

  test('GET /api/auth/csrf-token returns a token', async ({ request }) => {
    const res = await request.get('http://localhost:3001/api/auth/csrf-token');
    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(body).toHaveProperty('csrfToken');
    expect(body.csrfToken.length).toBeGreaterThan(10);
  });

  test('GET /api/auth/nonce returns a nonce string', async ({ request }) => {
    const res = await request.get('http://localhost:3001/api/auth/nonce?address=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266');
    expect(res.status()).toBe(200);
    const nonce = await res.text();
    expect(nonce.length).toBeGreaterThan(5);
  });

  test('POST /api/listings without auth returns 401', async ({ request }) => {
    const res = await request.post('http://localhost:3001/api/listings', {
      data: { title: 'hack' },
    });
    expect(res.status()).toBe(401);
  });
});

// ────────────────────────────────────────────
// 5. Responsive – critical elements visible at both viewports
// ────────────────────────────────────────────
test.describe('Responsive Layout Checks', () => {
  test('login card is fully visible and not overflowing', async ({ page }) => {
    await page.goto('/login');
    await page.waitForLoadState('networkidle');

    const card = page.locator('div[class*="bg-[#14171E]"]').first();
    await expect(card).toBeVisible();

    const box = await card.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      const viewport = page.viewportSize();
      if (viewport) {
        // Card should not overflow the viewport width
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 2); // +2 for rounding
      }
    }
  });
});

// ────────────────────────────────────────────
// 6. Navigation flow – Login → Register → Login
// ────────────────────────────────────────────
test.describe('Navigation Flow', () => {
  test('can navigate login → register → login', async ({ page }) => {
    await page.goto('/login');
    await page.waitForLoadState('networkidle');
    await expect(page.getByText('Authenticate Protocol Session')).toBeVisible();

    // Click register link
    await page.locator('a[href="/register"]').click();
    await page.waitForURL('**/register');
    await expect(page.getByText('Provision Protocol Identity')).toBeVisible();

    // Click login link back
    await page.locator('a[href="/login"]').click();
    await page.waitForURL('**/login');
    await expect(page.getByText('Authenticate Protocol Session')).toBeVisible();
  });
});
