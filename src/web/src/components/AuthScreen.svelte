<script lang="ts">
  import { onMount } from 'svelte';
  import { Lock, LogIn, LogOut, ShieldX, TriangleAlert } from '@lucide/svelte';
  import type { AuthScreen } from '$lib/auth';

  let { screen }: { screen: AuthScreen } = $props();
  let passwordInput = $state<HTMLInputElement | null>(null);

  onMount(() => {
    if (screen.kind === 'password-login') passwordInput?.focus();
  });
</script>

<main class="auth-screen">
  <section class="card auth-card" aria-labelledby="auth-title">
    <p class="brand"><img class="logo" src="/icons/labby.svg" alt="" width="28" height="28" /><span>labby</span></p>
    <div class="auth-badge" aria-hidden="true">
      {#if screen.kind === 'forbidden'}<ShieldX size={22} />{:else if screen.kind === 'sign-in-failed'}<TriangleAlert size={22} />{:else if screen.kind === 'password-login'}<Lock size={22} />{:else}<LogOut size={22} />{/if}
    </div>
    {#if screen.kind === 'forbidden'}
      <h1 id="auth-title">Not allowed</h1>
      <p class="auth-msg">Signed in as <b>{screen.user}</b>, which isn’t allowed to use this dashboard.</p>
      <form method="post" action="/auth/logout">
        <button class="settings-btn auth-btn" type="submit"><LogOut size={16} />Sign out</button>
      </form>
    {:else if screen.kind === 'sign-in-failed'}
      <h1 id="auth-title">Sign-in didn't complete</h1>
      <p class="auth-msg">Something interrupted signing in. This can happen with several tabs open or an expired link.</p>
      <a class="settings-btn auth-btn" href="/"><LogIn size={16} />Sign in again</a>
    {:else if screen.kind === 'password-login'}
      <h1 id="auth-title">Sign in to Labby</h1>
      <p class="auth-msg">Enter the password for this Labby install.</p>
      <form class="auth-form" method="post" action="/auth/login">
        {#if screen.error}
          <p class="auth-error" id="auth-error" role="alert">{screen.error}</p>
        {/if}
        <label for="auth-password">Password</label>
        <input
          bind:this={passwordInput}
          id="auth-password"
          name="password"
          type="password"
          autocomplete="current-password"
          required
          aria-invalid={screen.error ? 'true' : undefined}
          aria-describedby={screen.error ? 'auth-error' : undefined}
        />
        <button class="settings-btn auth-btn auth-submit" type="submit"><LogIn size={16} />Sign in</button>
      </form>
    {:else}
      <h1 id="auth-title">Signed out</h1>
      <p class="auth-msg">Your Labby session has ended.</p>
      <a class="settings-btn auth-btn" href="/"><LogIn size={16} />Sign in again</a>
    {/if}
  </section>
</main>

<style>
  .auth-screen {
    min-height: 100vh;
    display: grid;
    place-items: center;
    padding: 24px 16px;
  }
  .auth-card {
    width: min(420px, 100%);
    padding: 32px 28px;
    text-align: center;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 14px;
  }
  .auth-badge {
    width: 52px;
    height: 52px;
    margin-top: 6px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    background: var(--glass-2);
    border: 1px solid var(--glass-brd);
    color: var(--accent-ink);
  }
  h1 {
    margin: 0;
    font-size: 1.25rem;
    font-weight: 800;
    letter-spacing: -0.01em;
  }
  .auth-msg {
    margin: 0;
    max-width: 32ch;
    color: var(--ink-dim);
    font-size: 0.92rem;
  }
  .auth-msg b {
    color: var(--ink);
  }
  .auth-form {
    width: 100%;
    display: flex;
    flex-direction: column;
    gap: 8px;
    text-align: left;
    margin-top: 4px;
  }
  .auth-form label {
    color: var(--ink);
    font-size: 0.9rem;
    font-weight: 700;
  }
  .auth-form input {
    width: 100%;
    box-sizing: border-box;
    padding: 12px 13px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--glass-brd);
    background: var(--glass-2);
    color: var(--ink);
    font: inherit;
    font-size: 16px;
  }
  .auth-form input:focus-visible {
    outline: 2px solid var(--focus-ring);
    outline-offset: 2px;
    border-color: var(--accent);
  }
  .auth-error {
    margin: 0 0 2px;
    padding: 9px 11px;
    border-radius: var(--radius-sm);
    background: rgba(255, 80, 70, 0.12);
    color: var(--down);
    font-size: 0.85rem;
    font-weight: 600;
  }
  /* `.card a` / `.card a:hover` in app.css recolor links inside cards (to the
     ink / accent color), which would put accent text on the accent button.
     Scoped selectors here out-rank them; white matches the Save button. */
  .auth-btn,
  .auth-btn:hover {
    color: #fff;
  }
  .auth-btn {
    margin-top: 8px;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    text-decoration: none;
  }
  .auth-submit {
    width: 100%;
    justify-content: center;
    margin-top: 4px;
  }
</style>
