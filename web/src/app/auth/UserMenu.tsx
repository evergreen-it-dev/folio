import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { useTranslation } from 'react-i18next';
import { Bot, Building2, ChartColumn, CircleHelp, Bug, Compass, GitBranch, HardDriveDownload, KeyRound, LogOut, MessageSquare, ScrollText, SlidersHorizontal, Trash2, Users } from 'lucide-react';
import { useAuth } from './AuthProvider';
import { Menu, MenuItem } from '../ui/Menu';
import { SettingsDialog } from './SettingsDialog';
import { HelpModal } from '../help/HelpModal';
import { ReportProblemDialog } from '../feedback/ReportProblemDialog';
import { isSentryEnabled } from '../../sentry';
import { ApiTokensModal } from '../tokens/ApiTokensModal';
import { GitCredentialsSettings } from '../git/GitCredentialsSettings';
import { clearGitConnectResult, peekGitConnectResult, stripGitConnectParam } from '../git/gitConnectReturn';
import { ConfluenceImportDialog } from '../import/ConfluenceImportDialog';
import { AssistantSettingsModal } from '../assistant/AssistantSettingsModal';
import { useAssistantAccess } from '../admin/assistant/useAssistantAccess';
import { dismissWhatsNew } from '../onboarding/whatsNewSteps';
import '../i18n/register';

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return (parts[0]![0] + parts[parts.length - 1]![0]).toUpperCase();
}

export interface UserMenuProps {
  /**
   * The space the sidebar is currently showing, if any — threaded through to
   * ConfluenceImportDialog so it can preselect "import into the space I'm
   * already in" instead of defaulting to nothing (owner report 22.09.2026).
   * Optional/defaulted because SettingsDialog.test.tsx renders <UserMenu />
   * standalone, outside any space context.
   */
  space?: string;
}

/** Sidebar-bottom user menu: avatar initials + name, opens to the account section (personal settings, tokens, git, AI), administration (instance-admin only), and sign-out. */
export function UserMenu({ space = '' }: UserMenuProps) {
  const { t } = useTranslation('app');
  const { user, logout, memberships } = useAuth();
  const navigate = useNavigate();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [tokensOpen, setTokensOpen] = useState(false);
  // Back from "Connect with GitHub" (?gitConnect=<result>): open "Git access", which shows the result.
  const [gitConnectResult, setGitConnectResult] = useState(peekGitConnectResult);
  const [gitCredentialsOpen, setGitCredentialsOpen] = useState(gitConnectResult !== null);
  useEffect(() => {
    if (gitConnectResult) stripGitConnectParam();
  }, [gitConnectResult]);
  const [importOpen, setImportOpen] = useState(false);
  const [assistantSettingsOpen, setAssistantSettingsOpen] = useState(false);
  // Space admins (not instance admins, who always have it in the admin section below)
  // get the analytics of their own spaces. Asked once per session when the sidebar
  // mounts — not when the menu opens — so the item is already known by the time the
  // panel is measured and positioned (it would otherwise grow after placement).
  // Asked only of someone who administers at least one space: for anybody else the answer is always 403.
  const administersASpace = Object.values(memberships ?? {}).includes('admin');
  const spaceAdminAccess = useAssistantAccess(!user.isAdmin && administersASpace);
  const showSpaceAnalytics = !user.isAdmin && spaceAdminAccess.isSuccess;

  return (
    <div className="shrink-0 border-t border-neutral-200 p-2 dark:border-neutral-800">
      <Menu
        triggerLabel={t('auth.userMenu.label')}
        className="w-full"
        // Opening the menu is finding the moved settings: the one-time hint has done its job.
        onOpenChange={(opened) => {
          if (opened) dismissWhatsNew();
        }}
        trigger={
          <span data-tour="user-menu" className="flex w-full items-center gap-2 px-1 py-0.5 text-left">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-neutral-800 text-xs font-semibold text-white dark:bg-neutral-200 dark:text-neutral-900">
              {initials(user.name)}
            </span>
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-neutral-800 dark:text-neutral-200">
              {user.name}
            </span>
          </span>
        }
      >
        {(close) => (
          <div className="w-56">
            {/* Leading with a lone unlabeled "Settings" item above a divider made it read like a menu header; group it in Account with the other personal items. */}
            <SectionLabel first>{t('auth.userMenu.sections.account')}</SectionLabel>
            <MenuItem
              icon={<SlidersHorizontal size={14} />}
              onSelect={() => {
                close();
                setSettingsOpen(true);
              }}
            >
              {t('auth.userMenu.settings')}
            </MenuItem>
            <MenuItem
              icon={<KeyRound size={14} />}
              onSelect={() => {
                close();
                setTokensOpen(true);
              }}
            >
              {t('tokens.title')}
            </MenuItem>
            <MenuItem
              icon={<GitBranch size={14} />}
              onSelect={() => {
                close();
                setGitCredentialsOpen(true);
              }}
            >
              {t('git.credentials.title')}
            </MenuItem>
            <MenuItem
              icon={<Bot size={14} />}
              onSelect={() => {
                close();
                setAssistantSettingsOpen(true);
              }}
            >
              {t('assistant.menu.label')}
            </MenuItem>
            {/* A space admin's analytics of their own spaces sits next to the other assistant
                item rather than under an "Administration" heading of its own (the instance
                admin's item lives in the admin section below). */}
            {showSpaceAnalytics && (
              <MenuItem
                icon={<ChartColumn size={14} />}
                onSelect={() => {
                  close();
                  navigate('/admin/assistant');
                }}
              >
                {t('auth.userMenu.assistantAnalytics')}
              </MenuItem>
            )}

            {user.isAdmin && <SectionLabel>{t('auth.userMenu.sections.admin')}</SectionLabel>}
            {user.isAdmin && (
              <MenuItem
                icon={<Users size={14} />}
                onSelect={() => {
                  close();
                  navigate('/admin/users');
                }}
              >
                {t('auth.userMenu.users')}
              </MenuItem>
            )}
            {user.isAdmin && (
              <MenuItem
                icon={<Building2 size={14} />}
                onSelect={() => {
                  close();
                  navigate('/admin/spaces');
                }}
              >
                {t('auth.userMenu.spaces')}
              </MenuItem>
            )}
            {user.isAdmin && (
              <MenuItem
                icon={<ChartColumn size={14} />}
                onSelect={() => {
                  close();
                  navigate('/admin/assistant');
                }}
              >
                {t('auth.userMenu.assistantAnalytics')}
              </MenuItem>
            )}
            {user.isAdmin && (
              <MenuItem
                icon={<MessageSquare size={14} />}
                onSelect={() => {
                  close();
                  navigate('/admin/integrations');
                }}
              >
                {t('auth.userMenu.chatIntegrations')}
              </MenuItem>
            )}
            {user.isAdmin && (
              <MenuItem
                icon={<ScrollText size={14} />}
                onSelect={() => {
                  close();
                  navigate('/admin/audit');
                }}
              >
                {t('auth.userMenu.auditLog')}
              </MenuItem>
            )}
            {user.isAdmin && (
              <MenuItem
                icon={<KeyRound size={14} />}
                onSelect={() => {
                  close();
                  navigate('/admin/auth');
                }}
              >
                {t('auth.userMenu.sso')}
              </MenuItem>
            )}
            {/* Trash round: instance-wide trash. Space admins reach the same
                page scoped to their space via the space menu (Sidebar.tsx). */}
            {user.isAdmin && (
              <MenuItem
                icon={<Trash2 size={14} />}
                onSelect={() => {
                  close();
                  navigate('/trash');
                }}
              >
                {t('trash.title')}
              </MenuItem>
            )}
            {/* Import stays available to non-admins; separate it from Account when Administration is hidden. */}
            {!user.isAdmin && <div role="separator" className="my-1 border-t border-neutral-200 dark:border-neutral-700" />}
            <MenuItem
              icon={<HardDriveDownload size={14} />}
              onSelect={() => {
                close();
                setImportOpen(true);
              }}
            >
              {t('import.title')}
            </MenuItem>

            <div className="mt-1 border-t border-neutral-200 pt-1 dark:border-neutral-700">
              <MenuItem
                icon={<Compass size={14} />}
                onSelect={() => {
                  close();
                  navigate('/welcome');
                }}
              >
                {t('onboarding.menuLabel')}
              </MenuItem>
              <MenuItem
                icon={<CircleHelp size={14} />}
                onSelect={() => {
                  close();
                  setHelpOpen(true);
                }}
              >
                {t('auth.userMenu.help')}
              </MenuItem>
              {/* Only while the operator has switched error reporting on (SENTRY_DSN): the report goes to Sentry and nowhere else. */}
              {isSentryEnabled() && (
                <MenuItem
                  icon={<Bug size={14} />}
                  onSelect={() => {
                    close();
                    setReportOpen(true);
                  }}
                >
                  {t('auth.userMenu.reportProblem')}
                </MenuItem>
              )}
              <MenuItem
                icon={<LogOut size={14} />}
                destructive
                onSelect={() => {
                  close();
                  logout();
                }}
              >
                {t('auth.userMenu.signOut')}
              </MenuItem>
              {/* A quiet credit line; a brand tagline, so it stays in English in every language. */}
              <div className="px-2.5 pb-0.5 pt-1.5 text-[10px] leading-none text-neutral-400 dark:text-neutral-500">
                Powered by{' '}
                <a
                  href="https://evergreen.team/"
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => close()}
                  className="hover:text-neutral-600 hover:underline dark:hover:text-neutral-300"
                >
                  Evergreen
                </a>
              </div>
            </div>
          </div>
        )}
      </Menu>

      {settingsOpen && <SettingsDialog user={user} onClose={() => setSettingsOpen(false)} />}
      {helpOpen && (
        <HelpModal
          onClose={() => setHelpOpen(false)}
          onReportProblem={
            isSentryEnabled()
              ? () => {
                  setHelpOpen(false);
                  setReportOpen(true);
                }
              : undefined
          }
        />
      )}
      {reportOpen && <ReportProblemDialog onClose={() => setReportOpen(false)} />}
      {tokensOpen && <ApiTokensModal onClose={() => setTokensOpen(false)} />}
      {gitCredentialsOpen && (
        <GitCredentialsSettings
          connectResult={gitConnectResult}
          onClose={() => {
            setGitCredentialsOpen(false);
            setGitConnectResult(null);
            clearGitConnectResult();
          }}
        />
      )}
      {importOpen && <ConfluenceImportDialog currentSpace={space} onClose={() => setImportOpen(false)} />}
      {assistantSettingsOpen && <AssistantSettingsModal space={space || null} onClose={() => setAssistantSettingsOpen(false)} />}
    </div>
  );
}

function SectionLabel({ children, first = false }: { children: ReactNode; first?: boolean }) {
  return (
    <div className={first ? 'px-2.5 pt-1 pb-1.5' : 'mt-1 border-t border-neutral-200 px-2.5 pt-2 pb-1.5 dark:border-neutral-700'}>
      <div className="text-xs font-medium text-neutral-400 dark:text-neutral-500">{children}</div>
    </div>
  );
}
