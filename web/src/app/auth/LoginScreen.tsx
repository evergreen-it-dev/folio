import { useEffect, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { ArrowRight, BookOpen, KeyRound, User } from 'lucide-react';
import type { DemoAccount, DemoInfo, SsoDiscoverResult, SsoProviderPublic } from '@shared/contracts';
import { track, trackOnce } from '../../analytics';
import { api, ApiError } from '../api';
import { useApiErrorText } from '../errorText';
import { LabeledInput } from '../ui/LabeledInput';
import { LoginLanguageSwitcher } from './LoginLanguageSwitcher';
import '../i18n/register';

export interface LoginScreenProps {
  /** Called after a successful login so the caller re-fetches auth state and swaps to the app. */
  onDone: () => void;
  /** GET /api/auth/state's `google` flag (older servers): shows the Google button when `ssoProviders` is absent. */
  google?: boolean;
  /** GET /api/auth/state's `ssoProviders` — one "Continue with …" button each (server/auth/oidc.ts). */
  ssoProviders?: SsoProviderPublic[];
  /** GET /api/auth/state's `demo` — present only on a public-demo instance (FOLIO_DEMO_MODE). The "sign in as…" block renders only when it lists accounts. */
  demo?: DemoInfo;
}

/** Codes the OIDC callback / SAML ACS append as `?authError=<code>` on every refusal (SsoErrorCode in server/auth/sso.ts). Anything unrecognized falls back to the generic message. */
const SSO_ERROR_KEYS: Record<string, string> = {
  domain: 'auth.login.ssoError.domain',
  unverified: 'auth.login.ssoError.unverified',
  disabled: 'auth.login.ssoError.disabled',
  no_account: 'auth.login.ssoError.noAccount',
  no_email: 'auth.login.ssoError.noEmail',
  link_unverified: 'auth.login.ssoError.linkUnverified',
  link_not_authoritative: 'auth.login.ssoError.linkNotAuthoritative',
  link_domain: 'auth.login.ssoError.linkDomain',
  already_linked: 'auth.login.ssoError.alreadyLinked',
  invite: 'auth.login.ssoError.invite',
  invite_email: 'auth.login.ssoError.inviteEmail',
  denied: 'auth.login.ssoError.denied',
  provider: 'auth.login.ssoError.provider',
  replay: 'auth.login.ssoError.replay',
  state: 'auth.login.ssoError.generic',
  exchange: 'auth.login.ssoError.generic',
};

/**
 * A same-origin path (path + query + hash) from a `returnTo` value, or undefined. Resolved by the URL parser rather
 * than by prefix checks: browsers strip tabs and newlines from URLs, so `/\t/evil.example` would pass a "starts with
 * `/` but not `//`" test and still navigate off-site.
 */
export function safeReturnPath(value: string | null | undefined): string | undefined {
  if (!value || typeof window === 'undefined' || !value.startsWith('/')) return undefined;
  let url: URL;
  try {
    url = new URL(value, window.location.origin);
  } catch {
    return undefined;
  }
  if (url.origin !== window.location.origin) return undefined;
  // `/.//evil.example` is of this origin, but the path left without its dot segment names another host.
  if (url.pathname.startsWith('//')) return undefined;
  if (url.pathname === '/login' || url.pathname.startsWith('/api/')) return undefined;
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * The page the person opened before signing in, as a same-origin relative path (path + query + hash) the server
 * brings them back to after single sign-on — or undefined for the root and /login (the default landing), where there
 * is nothing to return to. The `authError` of a previous failed attempt is dropped so a retry does not carry it.
 */
export function currentReturnTo(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  const { pathname, search, hash } = window.location;
  // `/login?returnTo=<path>` (the share page's "Sign in"): the page named there is where to come back to.
  if (pathname === '/login') return safeReturnPath(new URLSearchParams(search).get('returnTo'));
  if (!pathname.startsWith('/') || pathname.startsWith('//') || pathname === '/' || pathname === '/login') return undefined;
  const params = new URLSearchParams(search);
  params.delete('authError');
  const query = params.toString();
  return `${pathname}${query ? `?${query}` : ''}${hash}`;
}

/** /api/auth/oidc/<slug>/start or /api/auth/saml/<slug>/start — the server redirects to the provider. SAML takes no login hint. `returnTo` (default: the current page) is where the server lands the person after signing in. */
export function ssoStartUrl(slug: string, loginHint?: string, kind: SsoProviderPublic['kind'] = 'oidc', returnTo: string | undefined = currentReturnTo()): string {
  const params: string[] = [];
  if (kind !== 'saml' && loginHint && loginHint.includes('@')) params.push(`login_hint=${encodeURIComponent(loginHint.trim())}`);
  if (returnTo) params.push(`returnTo=${encodeURIComponent(returnTo)}`);
  return `/api/auth/${kind === 'saml' ? 'saml' : 'oidc'}/${encodeURIComponent(slug)}/start${params.length ? `?${params.join('&')}` : ''}`;
}

const EMAIL_LIKE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Reads `?authError=` off the current URL once, strips it from the address bar (so a reload/share never re-shows a stale error), and returns the translation key to render — or null. */
function useSsoAuthError(): string | null {
  const [key, setKey] = useState<string | null>(null);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const code = params.get('authError');
    if (!code) return;
    setKey(SSO_ERROR_KEYS[code] ?? SSO_ERROR_KEYS.exchange);
    params.delete('authError');
    const query = params.toString();
    window.history.replaceState({}, '', window.location.pathname + (query ? `?${query}` : '') + window.location.hash);
  }, []);

  return key;
}

/** Google's four-color "G" mark, inline (no brand asset in this repo). */
function GoogleIcon() {
  return (
    <svg viewBox="0 0 48 48" width="18" height="18" aria-hidden="true">
      <path fill="#EA4335" d="M24 9.5c3.4 0 6.4 1.2 8.8 3.5l6.6-6.6C35.3 2.5 30 0 24 0 14.6 0 6.5 5.4 2.5 13.2l7.7 6c1.9-5.6 7.1-9.7 13.8-9.7z" />
      <path fill="#4285F4" d="M46.5 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.6c-.5 3-2.2 5.5-4.7 7.2l7.4 5.7c4.3-4 6.8-9.9 6.8-17.4z" />
      <path fill="#FBBC05" d="M10.2 19.2a14.5 14.5 0 0 0 0 9.6l-7.7 6a24 24 0 0 1 0-21.6l7.7 6z" />
      <path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.4-5.7c-2.1 1.4-4.8 2.2-8.5 2.2-6.7 0-12-4.1-13.9-9.7l-7.7 6C6.5 42.6 14.6 48 24 48z" />
      <path fill="none" d="M0 0h48v48H0z" />
    </svg>
  );
}

/** The Folio mark: three overlapping circles. */
function FolioMark() {
  return (
    <span aria-hidden="true" className="relative inline-block h-[26px] w-7">
      <span className="absolute left-[7px] top-0 h-3.5 w-3.5 rounded-full bg-[#e05a6b]" />
      <span className="absolute left-0 top-[11px] h-3.5 w-3.5 rounded-full bg-[#4fb3c8]" />
      <span className="absolute left-3.5 top-[11px] h-3.5 w-3.5 rounded-full bg-[#f2b84b]" />
    </span>
  );
}

const DARK_CARD =
  'flex items-center gap-3.5 rounded-xl bg-[#141414] px-4 py-3.5 text-white no-underline hover:bg-black dark:bg-white dark:text-neutral-900 dark:hover:bg-neutral-200';

/** Single sign-on button: Google's mark for the `google` provider, a key for any other. Led by a dark card; `primary` is the compact inline variant of an enforced domain. */
function SsoButton({ provider, href, primary }: { provider: SsoProviderPublic; href: string; primary?: boolean }) {
  const { t } = useTranslation('app');
  const google = provider.slug === 'google';
  const label = google ? t('auth.login.google') : t('auth.login.continueWith', { name: provider.name });
  if (primary) {
    return (
      <a
        href={href}
        className="flex items-center justify-center gap-2 rounded-md bg-neutral-900 px-3 py-2 text-sm font-medium text-white hover:bg-neutral-800 dark:bg-white dark:text-neutral-900 dark:hover:bg-neutral-200"
      >
        {google ? <GoogleIcon /> : <KeyRound size={16} aria-hidden="true" />}
        {label}
      </a>
    );
  }
  return (
    <a href={href} className={`${DARK_CARD} min-h-[60px]`}>
      <span
        aria-hidden="true"
        className={`flex h-9 w-9 flex-none items-center justify-center rounded-full text-neutral-900 ${google ? 'bg-white' : 'bg-[#4fb3c8]'}`}
      >
        {google ? <GoogleIcon /> : <KeyRound size={18} />}
      </span>
      <span className="flex-1 text-base font-semibold">{label}</span>
      <ArrowRight size={20} aria-hidden="true" />
    </a>
  );
}

/** Where the public Handbook site lives on a demo server (opensource/demo/README.md). */
const HANDBOOK_SLUG = 'folio-handbook';

/** True once GET /api/public/spaces/<slug> answers: the server has a published Handbook, so the demo card may link to it. */
function usePublishedHandbook(enabled: boolean): boolean {
  const [published, setPublished] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    fetch(`/api/public/spaces/${HANDBOOK_SLUG}`)
      .then((res) => {
        if (!cancelled && res && res.ok) setPublished(true);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [enabled]);
  return published;
}

/**
 * Shown whenever GET /api/auth/state reports no user (fresh visit or a session dropped mid-use). Localized from
 * localStorage/browser language (round 10) — there's no session yet to carry a profile preference.
 *
 * Email first (docs/AUTH.md): once the typed email's domain belongs to a single sign-on provider
 * (POST /api/auth/sso/discover), that provider's button leads; where the provider ENFORCES single sign-on the
 * password field disappears. `/login?local` keeps it for an instance admin's audited break-glass sign-in.
 */
export function LoginScreen({ onDone, google, ssoProviders, demo }: LoginScreenProps) {
  const { t } = useTranslation('app');
  const errorText = useApiErrorText();
  const ssoErrorKey = useSsoAuthError();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [discovered, setDiscovered] = useState<(SsoDiscoverResult & { email: string }) | null>(null);
  const local = typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('local');
  const providers: SsoProviderPublic[] = ssoProviders ?? (google ? [{ slug: 'google', name: 'Google' }] : []);
  const hasProviders = providers.length > 0;

  // Debounced: the domain only, once the email looks complete; never when no provider is configured.
  useEffect(() => {
    const value = email.trim();
    if (!hasProviders || !EMAIL_LIKE.test(value)) {
      setDiscovered(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      api
        .ssoDiscover(value)
        .then((result) => {
          if (!cancelled && result && typeof result === 'object') setDiscovered({ provider: result.provider ?? null, enforced: Boolean(result.enforced), email: value });
        })
        .catch(() => {});
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [email, hasProviders]);

  const routed = discovered && discovered.email === email.trim() ? discovered : null;
  const enforced = Boolean(routed?.enforced && routed.provider) && !local;

  // Once the typed email's provider is enforced, its inline button below leads; the top list drops it so the same button never shows twice.
  const topProviders = enforced && routed?.provider ? providers.filter((p) => p.slug !== routed.provider!.slug) : providers;

  const login = useMutation({
    mutationFn: (credentials: { email: string; password: string }) => api.login(credentials.email, credentials.password, local),
    onSuccess: (_data, credentials) => {
      // Only a sign-in as one of the public demo accounts is reported, and only the account's short name.
      const account = (demo?.accounts ?? []).find((a) => a.email.toLowerCase() === credentials.email.trim().toLowerCase());
      if (account) track('demo_login', { account: account.email.split('@')[0] ?? 'demo' });
      onDone();
    },
  });
  const demoAccounts = demo?.accounts ?? [];
  const isDemo = demoAccounts.length > 0;
  const [emailOpen, setEmailOpen] = useState(false);
  // The demo leads with one click; the email form stays behind a link until asked for, an SSO error is on screen, or a sign-in failed.
  const showForm = !isDemo || emailOpen || local || Boolean(ssoErrorKey) || login.isError;
  const handbookPublished = usePublishedHandbook(isDemo);

  useEffect(() => {
    if (isDemo) trackOnce('demo_login_screen_view', 'login');
  }, [isDemo]);

  /** One click fills the form (so a failure is visible next to the fields) and signs in. */
  const signInAs = (account: DemoAccount) => {
    track('demo_login_card_click', { account: account.email.split('@')[0] ?? 'demo' });
    setEmail(account.email);
    setPassword(account.password);
    login.mutate({ email: account.email, password: account.password });
  };
  const [mainAccount, ...otherAccounts] = demoAccounts;

  const providerList = topProviders.length > 0 && !local && (
    <>
      <div className="flex flex-col gap-2">
        {topProviders.map((p) => (
          <SsoButton key={p.slug} provider={p} href={ssoStartUrl(p.slug, routed?.provider?.slug === p.slug ? email : undefined, p.kind)} />
        ))}
      </div>
      <div className="my-6 flex items-center gap-3 text-xs text-neutral-500 dark:text-neutral-500">
        <div className="h-px flex-1 bg-neutral-200 dark:bg-neutral-800" />
        {t('auth.login.orWithEmail')}
        <div className="h-px flex-1 bg-neutral-200 dark:bg-neutral-800" />
      </div>
    </>
  );
  // With a provider or the demo card above, the form's own button is the quiet one; the form leads (dark button) only when nothing else does.
  const submitLeads = (topProviders.length === 0 || local) && !isDemo;

  const emailForm = (
    <form
      className="flex flex-col gap-3.5"
      onSubmit={(e) => {
        e.preventDefault();
        if (enforced && routed?.provider) {
          window.location.assign(ssoStartUrl(routed.provider.slug, email, routed.provider.kind));
          return;
        }
        login.mutate({ email, password });
      }}
    >
      <LabeledInput
        label="Email"
        type="email"
        required
        // No autofocus on the demo: the one-click button is the lead there, and a focused field pops the keyboard up on a phone.
        autoFocus={!isDemo}
        autoComplete="username"
        value={email}
        onChange={(e) => setEmail(e.target.value)}
      />
      {enforced && routed?.provider ? (
        <div className="flex flex-col gap-2">
          <p className="text-sm text-neutral-600 dark:text-neutral-400">{t('auth.login.ssoEnforced', { name: routed.provider.name })}</p>
          <SsoButton provider={routed.provider} href={ssoStartUrl(routed.provider.slug, email, routed.provider.kind)} primary />
        </div>
      ) : (
        <>
          {routed?.provider && !local && (
            <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('auth.login.ssoAvailable', { name: routed.provider.name })}</p>
          )}
          <LabeledInput
            label={t('auth.password')}
            type="password"
            required
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </>
      )}
      {login.isError && !enforced && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          {/* QA-3 #9: this used to be `error instanceof ApiError ?
              error.message : t(...)` — the server's own English
              ("invalid email or password") under a Ukrainian sign-in
              heading. errorText() localizes what the server said and
              keeps this key as the fallback. */}
          {errorText(login.error, 'auth.login.failed')}
        </p>
      )}
      {login.isError && login.error instanceof ApiError && (login.error.body as { code?: string } | undefined)?.code === 'sso_required' && routed?.provider && (
        <SsoButton provider={routed.provider} href={ssoStartUrl(routed.provider.slug, email, routed.provider.kind)} primary />
      )}
      {!enforced && (
        <button
          type="submit"
          disabled={login.isPending}
          className={
            submitLeads
              ? 'mt-1 h-11 rounded-[10px] bg-[#141414] px-3 text-sm font-semibold text-white hover:bg-black disabled:opacity-50 dark:bg-white dark:text-neutral-900 dark:hover:bg-neutral-200'
              : 'mt-1 h-11 rounded-[10px] border border-neutral-900 bg-white px-3 text-sm font-semibold text-neutral-900 hover:bg-neutral-100 disabled:opacity-50 dark:border-neutral-200 dark:bg-transparent dark:text-neutral-100 dark:hover:bg-neutral-800'
          }
        >
          {login.isPending ? t('auth.login.loggingIn') : t('auth.login.submit')}
        </button>
      )}
    </form>
  );

  const notices = (
    <>
      {ssoErrorKey && (
        <p role="alert" className="mb-4 text-sm text-red-600 dark:text-red-400">
          {t(ssoErrorKey)}
        </p>
      )}
      {local && (
        <p className="mb-4 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
          {t('auth.login.breakGlass')}
        </p>
      )}
    </>
  );

  return (
    <div className="relative flex h-full overflow-y-auto bg-white p-5 dark:bg-neutral-950">
      <LoginLanguageSwitcher />
      {/* m-auto (not items-center on the parent): centers a short screen, yet lets a tall one (demo cards on a phone) scroll from its top. */}
      <main className="m-auto w-full max-w-[420px] py-12">
        {isDemo && mainAccount ? (
          <>
            <div className="mb-4 flex items-center gap-2 text-[13px] text-neutral-600 dark:text-neutral-400">
              <span aria-hidden="true" className="h-2 w-2 rounded-full bg-[#2f9e6b]" />
              {t('auth.demo.badge')}
            </div>
            <h1 className="m-0 text-[30px] font-bold leading-[1.15] tracking-tight text-neutral-900 sm:text-[32px] dark:text-neutral-100">{t('auth.demo.title')}</h1>
            <p className="mb-0 mt-3 text-base leading-normal text-neutral-600 dark:text-neutral-400">{t('auth.demo.subtitle')}</p>
            <div className="mt-7">{notices}</div>
            <button
              type="button"
              disabled={login.isPending}
              onClick={() => signInAs(mainAccount)}
              className={`${DARK_CARD} min-h-16 w-full text-left disabled:opacity-60`}
            >
              <span aria-hidden="true" className="flex h-10 w-10 flex-none items-center justify-center rounded-full bg-[#e8a87c] text-neutral-900">
                <User size={20} />
              </span>
              <span className="flex flex-1 flex-col gap-0.5">
                <span className="text-base font-semibold">{t('auth.demo.continue')}</span>
                <span className="text-[13px] text-neutral-300 dark:text-neutral-600">
                  {t('auth.demo.signedInAs', { name: mainAccount.name })}
                  {mainAccount.description ? ` · ${mainAccount.description}` : ''}
                </span>
              </span>
              <ArrowRight size={20} aria-hidden="true" />
            </button>
            {otherAccounts.length > 0 && (
              <ul className="mt-2 flex flex-col gap-2">
                {otherAccounts.map((account) => (
                  <li key={account.email}>
                    <button
                      type="button"
                      disabled={login.isPending}
                      aria-label={t('auth.demo.signInAs', { name: account.name })}
                      onClick={() => signInAs(account)}
                      className="w-full rounded-[10px] border border-neutral-300 bg-white px-3.5 py-2.5 text-left hover:bg-neutral-50 disabled:opacity-50 dark:border-neutral-700 dark:bg-neutral-900 dark:hover:bg-neutral-800"
                    >
                      <span className="block truncate text-sm font-medium text-neutral-900 dark:text-neutral-100">{account.name}</span>
                      {account.description && <span className="mt-0.5 block text-xs text-neutral-600 dark:text-neutral-400">{account.description}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <p className="mb-0 mt-2.5 text-[13px] text-neutral-600 dark:text-neutral-400">
              {demo?.resetHours === 24 ? t('auth.demo.freshDaily') : t('auth.demo.freshRegular')}
            </p>
            {handbookPublished && (
              <>
                <div className="my-6 flex items-center gap-3 text-xs text-neutral-500">
                  <div className="h-px flex-1 bg-neutral-200 dark:bg-neutral-800" />
                  {t('auth.login.orDivider')}
                  <div className="h-px flex-1 bg-neutral-200 dark:bg-neutral-800" />
                </div>
                <a
                  href={`/public/${HANDBOOK_SLUG}`}
                  className="flex min-h-[48px] items-center gap-3 rounded-[10px] border border-neutral-200 px-3.5 py-3 no-underline hover:bg-neutral-100 dark:border-neutral-700 dark:hover:bg-neutral-800"
                >
                  <BookOpen size={20} className="flex-none text-neutral-600 dark:text-neutral-400" aria-hidden="true" />
                  <span className="flex flex-1 flex-col gap-0.5">
                    <span className="text-sm font-medium text-neutral-900 dark:text-neutral-100">{t('auth.demo.handbook')}</span>
                    <span className="text-xs text-neutral-600 dark:text-neutral-400">{t('auth.demo.handbookHint')}</span>
                  </span>
                </a>
              </>
            )}
            {showForm ? (
              <div className="mt-6">
                {providerList}
                {emailForm}
              </div>
            ) : (
              <p className="mb-0 mt-6 text-[13px] text-neutral-600 dark:text-neutral-400">
                {t('auth.demo.haveAccount')}{' '}
                <button
                  type="button"
                  onClick={() => setEmailOpen(true)}
                  className="cursor-pointer border-0 bg-transparent p-0 text-[13px] text-neutral-900 underline dark:text-neutral-100"
                >
                  {t('auth.demo.logInWithEmail')}
                </button>
              </p>
            )}
          </>
        ) : (
          <>
            <div className="mb-5 flex items-center gap-2.5">
              <FolioMark />
              <span className="text-[17px] font-semibold text-neutral-900 dark:text-neutral-100">Folio</span>
            </div>
            <h1 className="m-0 text-[30px] font-bold leading-[1.15] tracking-tight text-neutral-900 sm:text-[32px] dark:text-neutral-100">{t('auth.login.title')}</h1>
            <p className="mb-0 mt-3 text-base leading-normal text-neutral-600 dark:text-neutral-400">{t('auth.login.subtitle')}</p>
            <div className="mt-7">
              {notices}
              {providerList}
              {emailForm}
            </div>
            {!local && <p className="mb-0 mt-5 text-[13px] text-neutral-600 dark:text-neutral-400">{t('auth.login.invite')}</p>}
          </>
        )}
      </main>
    </div>
  );
}
