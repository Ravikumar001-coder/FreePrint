import { test, expect, APIRequestContext } from '@playwright/test';

/**
 * Sign up and confirm the emailed code. Dev servers without SMTP return the code as
 * `dev_code`. Resolves to the verify-email response, which carries { token, user }.
 */
async function registerAndVerify(request: APIRequestContext, options: { data: { name: string; email: string; password: string } }) {
  const reg = await request.post('/api/auth/register', options);
  if (reg.status() !== 200) return reg;
  const { dev_code, email, verification_token } = await reg.json();
  if (!dev_code) throw new Error('No dev_code returned: run e2e tests against a dev server with EMAIL_DEV_MODE=true and no SMTP.');
  return request.post('/api/auth/verify-email', { data: { email, code: dev_code, verification_token } });
}


test.describe('Authentication Flow', () => {
  test('User can register and login successfully', async ({ page }) => {
    // 1. Navigate to the app
    await page.goto('/');
    
    // 2. Click the Login button in the header
    await page.click('text=Login');
    
    // Wait for modal to appear
    await expect(page.locator('text=Welcome Back')).toBeVisible();

    // 3. Switch to Registration form
    await page.click('text=Sign up here');
    await expect(page.locator('text=Create Account')).toBeVisible();

    // 4. Fill out the registration form
    // Since we need unique emails for each test run, append a random string
    const randomSuffix = Math.random().toString(36).substring(2, 8);
    const testEmail = `playwright_test_${randomSuffix}@example.com`;
    
    await page.fill('input[placeholder="Full Name"]', 'Playwright Tester');
    await page.fill('input[placeholder="Email Address"]', testEmail);
    await page.fill('input[placeholder="Password"]', 'Password123!');
    
    // 5. Submit the form
    await page.click('button:has-text("Sign Up")');
    await expect(page.getByRole('dialog', { name: 'Verify Your Email' })).toBeVisible();
    await page.click('button:has-text("Verify Email")');

    // 6. Verify success (modal closes, Logout button appears)
    // The "Welcome Back" or "Create Account" should disappear
    await expect(page.locator('text=Create Account')).toBeHidden();
    
    // The "Logout" button should be visible in the header
    await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible();
    
    // The user should now be authenticated and be able to see their stats panel or normal dashboard
    // Check if the auth token is present in localStorage
    const token = await page.evaluate(() => localStorage.getItem('imposer_token'));
    expect(token).toBeTruthy();
  });
});

test.describe('Auth modal UX & session', () => {
  const password = 'Password123!';
  const newEmail = () => `pw_auth_${Math.random().toString(36).substring(2, 8)}@example.com`;

  test('modal: autofocus, inline validation, show/hide password, Escape and backdrop close', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('button', { name: 'Login', exact: true }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Welcome Back' });
    await expect(dialog).toBeVisible();
    await expect(page.locator('input[placeholder="Email Address"]')).toBeFocused();

    // Inline validation, no request sent
    await page.fill('input[placeholder="Email Address"]', 'not-an-email');
    await page.fill('input[placeholder="Password"]', 'short');
    await page.click('button[type="submit"]');
    await expect(dialog.getByText('Enter a valid email address')).toBeVisible();
    await expect(dialog.getByText('at least 8 characters')).toBeVisible();

    // Show / hide password
    const pw = page.locator('input[placeholder="Password"]');
    await expect(pw).toHaveAttribute('type', 'password');
    await page.getByRole('button', { name: 'Show password' }).click();
    await expect(pw).toHaveAttribute('type', 'text');
    await page.getByRole('button', { name: 'Hide password' }).click();
    await expect(pw).toHaveAttribute('type', 'password');

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    await page.getByRole('button', { name: 'Login', exact: true }).first().click();
    await expect(dialog).toBeVisible();
    await page.mouse.click(5, 5); // backdrop
    await expect(dialog).toBeHidden();
  });

  test('wrong password shows a friendly inline error', async ({ page, request }) => {
    const email = newEmail();
    await registerAndVerify(request, { data: { name: 'Wrong Pw', email, password } });
    await page.goto('/');
    await page.getByRole('button', { name: 'Login', exact: true }).first().click();
    await page.fill('input[placeholder="Email Address"]', email);
    await page.fill('input[placeholder="Password"]', 'Wrongpass1!');
    await page.click('button[type="submit"]');
    await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Incorrect email or password');
  });

  test('session survives reload; logout clears tier and session', async ({ page, request }) => {
    const email = newEmail();
    await registerAndVerify(request, { data: { name: 'Reload User', email, password } });
    await page.goto('/');
    await page.getByRole('button', { name: 'Login', exact: true }).first().click();
    await page.fill('input[placeholder="Email Address"]', email.toUpperCase()); // emails are case-insensitive
    await page.fill('input[placeholder="Password"]', password);
    await page.click('button[type="submit"]');
    await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible();

    await page.reload();
    await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible();

    await page.getByRole('button', { name: 'Account menu' }).click();
    await page.getByRole('button', { name: 'Logout' }).click();
    await expect(page.getByRole('button', { name: 'Login', exact: true }).first()).toBeVisible();
    await expect(page.getByText('VIEW PLANS')).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('imposer_token'))).toBeNull();
    expect(await page.evaluate(() => localStorage.getItem('imposer_current_plan_id'))).toBeNull();
    await expect(page.getByRole('button', { name: 'Log in to redeem vouchers' })).toBeVisible();
  });

  test('forgot password → reset → log in with new password', async ({ page, request }) => {
    const email = newEmail();
    await registerAndVerify(request, { data: { name: 'Reset User', email, password } });
    await page.goto('/');
    await page.getByRole('button', { name: 'Login', exact: true }).first().click();
    await page.click('text=Forgot your password?');
    await page.fill('input[placeholder="Email Address"]', email);
    await page.click('button:has-text("Send Reset Link")');
    // Dev server returns the token, so the modal moves to the "set new password" step pre-filled.
    await expect(page.getByRole('dialog', { name: 'Set New Password' })).toBeVisible();
    await page.fill('input[placeholder="New Password"]', 'NewPassword456!');
    await page.click('button:has-text("Update Password")');
    await expect(page.getByRole('dialog', { name: 'Welcome Back' })).toBeVisible();
    await page.fill('input[placeholder="Email Address"]', email);
    await page.fill('input[placeholder="Password"]', 'NewPassword456!');
    await page.click('button[type="submit"]');
    await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible();
  });

  test('protected download opens login and resumes after login', async ({ page, request }) => {
    const email = newEmail();
    await registerAndVerify(request, { data: { name: 'Resume User', email, password } });
    // A fresh account may lack credits for the export; the server's alert is expected and dismissed.
    page.on('dialog', d => d.dismiss().catch(() => {}));
    await page.goto('/');
    await page.getByRole('button', { name: /Download/ }).first().click();
    await expect(page.getByText('Log in to download your imposed PDF.')).toBeVisible();
    // The resumed action must reach the backend job check without re-opening the login modal.
    const track = page.waitForRequest(req => req.url().endsWith('/api/jobs/track') && req.method() === 'POST');
    await page.fill('input[placeholder="Email Address"]', email);
    await page.fill('input[placeholder="Password"]', password);
    await page.click('button[type="submit"]');
    const req = await track;
    expect(req.headers()['authorization']).toMatch(/^Bearer /);
    await req.response();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });
});

test.describe('Email verification', () => {
  const password = 'Password123!';
  const rnd = () => Math.random().toString(36).substring(2, 8);

  test('sign-up requires the emailed code; a wrong code is rejected', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('button', { name: 'Login', exact: true }).first().click();
    await page.click('text=Sign up here');
    await page.fill('input[placeholder="Full Name"]', 'Verify User');
    await page.fill('input[placeholder="Email Address"]', `pw_verify_${rnd()}@example.com`);
    await page.fill('input[placeholder="Password"]', password);
    await page.click('button:has-text("Sign Up")');

    const dialog = page.getByRole('dialog', { name: 'Verify Your Email' });
    await expect(dialog).toBeVisible();
    // Not logged in yet
    expect(await page.evaluate(() => localStorage.getItem('imposer_token'))).toBeNull();

    const codeInput = page.locator('input[placeholder="6-digit code"]');
    const realCode = await codeInput.inputValue();
    expect(realCode).toMatch(/^\d{6}$/);
    const wrong = realCode === '000000' ? '111111' : '000000';
    await codeInput.fill(wrong);
    await page.click('button:has-text("Verify Email")');
    await expect(dialog.getByRole('alert')).toContainText('Incorrect code');

    await codeInput.fill(realCode);
    await page.click('button:has-text("Verify Email")');
    await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible();
  });

  test('logging in to an unverified account asks for the code', async ({ page, request }) => {
    const email = `pw_unverified_${rnd()}@example.com`;
    const reg = await request.post('/api/auth/register', { data: { name: 'Unverified', email, password } });
    expect((await reg.json()).verification_required).toBe(true);

    // No session is usable before verification
    const login = await request.post('/api/auth/login', { data: { email, password } });
    expect(login.status()).toBe(403);
    expect((await login.json()).code).toBe('EMAIL_NOT_VERIFIED');

    await page.goto('/');
    await page.getByRole('button', { name: 'Login', exact: true }).first().click();
    await page.fill('input[placeholder="Email Address"]', email);
    await page.fill('input[placeholder="Password"]', password);
    await page.click('button[type="submit"]');
    await expect(page.getByRole('dialog', { name: 'Verify Your Email' })).toBeVisible();
    await page.click('button:has-text("Verify Email")');
    await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible();
  });

  test('a stranger who only knows the email cannot verify, resend, or lock the user out', async ({ request }) => {
    const email = `pw_stranger_${rnd()}@example.com`;
    const reg = await (await request.post('/api/auth/register', { data: { name: 'Target', email, password } })).json();
    expect(reg.verification_token).toBeTruthy();

    // Even the right code is refused without the session token...
    let r = await request.post('/api/auth/verify-email', { data: { email, code: reg.dev_code } });
    expect(r.status()).toBe(400);
    r = await request.post('/api/auth/resend-verification', { data: { email, verification_token: 'nope' } });
    expect(r.status()).toBe(400);
    // ...and a flood of wrong guesses without it doesn't count against the account.
    for (let i = 0; i < 12; i++) {
      await request.post('/api/auth/verify-email', { data: { email, code: '000000', verification_token: 'x'.repeat(48) } });
    }
    r = await request.post('/api/auth/verify-email', { data: { email, code: reg.dev_code, verification_token: reg.verification_token } });
    expect(r.status()).toBe(200);
    expect((await r.json()).token).toBeTruthy();
  });

  test('sign-up with a domain that cannot receive mail is rejected (needs DNS)', async ({ request }) => {
    const resp = await request.post('/api/auth/register', {
      data: { name: 'Bad Domain', email: `someone@no-such-domain-${rnd()}${rnd()}.com`, password },
    });
    expect(resp.status()).toBe(400);
    expect((await resp.json()).error).toMatch(/can't receive email/);
  });
});
