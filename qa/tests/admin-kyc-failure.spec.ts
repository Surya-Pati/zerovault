import crypto from 'crypto';
import { test, expect } from '@playwright/test';

function createTestAdminJwt(): string {
  const b64 = (obj: object) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const header = b64({ alg: 'HS256', typ: 'JWT' });
  const now = Math.floor(Date.now() / 1000);
  const payload = b64({ userId: 'admin_id', role: 'ADMIN', iat: now, exp: now + 3600 });
  const secret = process.env.JWT_SECRET || 'dev_insecure_jwt_secret_fallback_32chars';
  const sig = crypto.createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

test.describe('Admin KYC Failure (Late Revert / Out of Gas)', () => {
  // Admin dashboard is a desktop-only surface; skip on mobile viewports
  test.beforeEach(async ({}, testInfo) => {
    if (testInfo.project.name.includes('Mobile')) test.skip();
  });

  test('UI correctly handles transaction failing after submission', async ({ page }) => {
    // 1. Provide a valid signed admin session cookie
    await page.context().addCookies([
      {
        name: 'session',
        value: createTestAdminJwt(),
        domain: 'localhost',
        path: '/',
        httpOnly: true,
      },
      {
        name: 'is_logged_in',
        value: '1',
        domain: 'localhost',
        path: '/',
      }
    ]);

    // 2. Intercept backend APIs to mock an admin session and a pending buyer
    await page.route('**/api/auth/me', async (route) => {
      await route.fulfill({
        status: 200,
        json: {
          user: {
            id: 'admin_id',
            wallet_address: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
            role: 'ADMIN',
            verified_buyer: true,
          }
        }
      });
    });

    await page.route('**/api/auth/buyers', async (route) => {
      await route.fulfill({
        status: 200,
        json: {
          buyers: [
            {
              id: 'buyer_id_1',
              wallet_address: '0x1111222233334444555566667777888899990000',
              role: 'BUYER',
              verified_buyer: false,
              profile_name: 'Test Buyer',
            }
          ]
        }
      });
    });

    // Mock the Web3 window.ethereum provider to simulate late revert
    await page.addInitScript(() => {
      const expectedChainHex = '0xaa36a7';
      // @ts-ignore
      window.ethereum = {
        isMetaMask: true,
        request: async ({ method, params }: any) => {
          if (method === 'eth_requestAccounts' || method === 'eth_accounts') {
            return ['0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC'];
          }
          if (method === 'eth_chainId') {
            return expectedChainHex;
          }
          if (method === 'eth_getCode') {
            return '0x60806040';
          }
          if (method === 'eth_sendTransaction') {
            // Transaction submitted successfully! Returns a tx hash.
            return '0x9999999999999999999999999999999999999999999999999999999999999999';
          }
          if (method === 'eth_getTransactionReceipt') {
            // Late failure: The RPC says the transaction was mined but REVERTED (status 0)
            return {
              transactionHash: params[0],
              blockNumber: '0x1b4',
              status: '0x0', // 0 indicates failure/revert!
            };
          }
          if (method === 'eth_call' || method === 'eth_estimateGas') {
            // bypass estimations
            return '0x01';
          }
          return null;
        },
        on: () => {},
        removeListener: () => {},
      };
    });

    // 3. Navigate to admin page
    await page.goto('/admin');
    await page.waitForLoadState('networkidle');

    // Ensure we are logged in as admin and the mock buyer is visible
    await expect(page.getByText('Test Buyer')).toBeVisible();

    // 4. Click Authorize KYC
    const approveBtn = page.getByRole('button', { name: /Authorize KYC/i });
    await expect(approveBtn).toBeVisible();
    await approveBtn.click();

    // 5. The UI should catch the receipt.status === 0 and display the revert error banner
    const errorContainer = page.locator('[class*="text-[#DC2626]"]').first();
    await expect(errorContainer).toBeVisible({ timeout: 5000 });
    const errorMessage = await errorContainer.textContent();
    expect(errorMessage).toMatch(/reverted|failed|execution/i);
    console.log('Intercepted Error Message in UI:', errorMessage);

    // Verify it doesn't say success
    await expect(page.getByText(/Successfully authorized KYC|Transaction confirmed!/i)).not.toBeVisible();
    
    // Verify the approve button returns to a clickable state (not stuck in loading)
    await expect(approveBtn).not.toBeDisabled();
  });
});
