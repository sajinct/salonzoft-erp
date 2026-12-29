import { CdkMenu, CdkMenuItem, CdkMenuTrigger } from '@angular/cdk/menu';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { LucideDynamicIcon } from '@lucide/angular';
import { filter } from 'rxjs';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { AuthService } from '../core/auth/auth.service';
import { LockScreen, LockService } from '../core/auth/lock-screen';
import { I18nService, TranslateDynamicPipe, TranslatePipe } from '../core/i18n/i18n.service';
import { NavItem, visibleNav } from '../core/navigation/nav-items';
import { AppUpdateService } from '../core/services/app-update.service';
import { ThemeService } from '../core/services/theme.service';
import { ToastService } from '../core/services/toast.service';
import { TenantContextService } from '../core/tenant/tenant-context.service';

@Component({
  selector: 'sz-app-shell',
  imports: [RouterOutlet, RouterLink, RouterLinkActive, LucideDynamicIcon, TranslatePipe, TranslateDynamicPipe, CdkMenuTrigger, CdkMenu, CdkMenuItem, LockScreen],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="min-h-screen transition-[padding] duration-200" [class.lg:ps-60]="!collapsed()" [class.lg:ps-[4.5rem]]="collapsed()">
      <!-- Mobile backdrop -->
      @if (menuOpen()) {
        <div class="fixed inset-0 z-30 bg-black/40 lg:hidden" (click)="menuOpen.set(false)"></div>
      }

      <!-- Sidebar (compact 72px icon rail by default at 1024x768, expandable to 240px) -->
      <aside
        class="fixed inset-y-0 start-0 z-40 flex flex-col border-e border-line bg-surface transition-[transform,width] duration-200 lg:translate-x-0"
        [class.w-60]="!collapsed() || menuOpen()"
        [class.lg:w-[4.5rem]]="collapsed()"
        [class.-translate-x-full]="!menuOpen() && !i18n.isRtl()"
        [class.translate-x-full]="!menuOpen() && i18n.isRtl()"
      >
        <div class="flex h-14 shrink-0 items-center gap-3 border-b border-line px-4" [class.lg:justify-center]="collapsed()" [class.lg:px-2]="collapsed()">
          <span class="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-primary text-on-primary"><svg lucideIcon="sparkles" [size]="18"></svg></span>
          <div class="min-w-0" [class.lg:hidden]="collapsed()">
            <p class="font-[family-name:var(--font-display)] text-base font-semibold leading-tight">{{ 'app.name' | t }}</p>
            <p class="truncate text-xs text-muted">{{ businessName() }}</p>
          </div>
        </div>

        <nav class="no-scrollbar flex-1 overflow-y-auto overscroll-contain px-2.5 py-2" aria-label="Main">
          @for (section of sections(); track section.key; let first = $first) {
            <p class="px-3 pb-1 pt-3 text-[11px] font-semibold uppercase tracking-wider text-muted" [class.lg:hidden]="collapsed()">{{ section.label }}</p>
            @if (collapsed() && !first) {
              <div class="my-2 hidden border-t border-line/70 lg:block"></div>
            }
            @for (item of section.items; track item.path) {
              <a
                [routerLink]="item.path"
                routerLinkActive="!bg-primary-soft !text-primary"
                class="group flex min-h-11 items-center gap-3 rounded-xl px-3 py-2 text-sm font-medium text-ink/80 transition-colors hover:bg-surface-2 hover:text-ink active:scale-[0.98]"
                [class.lg:justify-center]="collapsed()"
                [class.lg:px-0]="collapsed()"
                [class.opacity-60]="item.phase"
                [attr.title]="collapsed() ? (item.key | t) : null"
                (click)="menuOpen.set(false)"
              >
                <svg [lucideIcon]="item.icon" [size]="20" class="shrink-0"></svg>
                <span class="flex-1 truncate" [class.lg:sr-only]="collapsed()">{{ item.key | t }}</span>
                @if (item.phase) {
                  <span class="badge-muted" [class.lg:hidden]="collapsed()">{{ 'common.soon' | t }}</span>
                }
              </a>
            }
          }
        </nav>

        <div class="border-t border-line p-2.5 text-xs text-muted" [class.lg:hidden]="collapsed()">
          @if (ctx.context()?.subscription; as sub) {
            <p class="truncate px-2">{{ i18n.pick(sub.plan_name_en, sub.plan_name_ar) }} · {{ 'subscription.' + sub.status | tx }}</p>
          }
        </div>
      </aside>

      <!-- Top bar -->
      <header class="sticky top-0 z-20 flex h-14 items-center gap-2 border-b border-line bg-bg/90 px-3 backdrop-blur sm:px-4">
        <button type="button" class="btn-icon lg:hidden" (click)="menuOpen.set(true)" [attr.aria-label]="'shell.openMenu' | t">
          <svg lucideIcon="menu" [size]="20"></svg>
        </button>
        <button
          type="button"
          class="btn-icon hidden lg:inline-flex"
          (click)="toggleSidebar()"
          [attr.aria-label]="'shell.toggleSidebar' | t"
          [attr.aria-expanded]="!collapsed()"
        >
          <svg [lucideIcon]="collapsed() ? 'panel-left-open' : 'panel-left-close'" [size]="20" class="rtl:rotate-180"></svg>
        </button>

        @if (ctx.branches().length > 1) {
          <label class="flex items-center gap-2 text-sm">
            <svg lucideIcon="store" [size]="16" class="text-muted"></svg>
            <span class="sr-only">{{ 'shell.branch' | t }}</span>
            <select class="input h-10 w-auto min-w-40" [value]="ctx.branchId() ?? ''" (change)="onBranchChange($event)">
              <option value="">{{ 'shell.allBranches' | t }}</option>
              @for (b of ctx.branches(); track b.id) {
                <option [value]="b.id">{{ i18n.pick(b.name_en, b.name_ar) }}</option>
              }
            </select>
          </label>
        } @else if (ctx.branches().length === 1) {
          <span class="flex items-center gap-2 text-sm text-muted">
            <svg lucideIcon="store" [size]="16"></svg> {{ i18n.pick(ctx.branches()[0].name_en, ctx.branches()[0].name_ar) }}
          </span>
        }

        <div class="ms-auto flex items-center gap-1">
          <button type="button" class="btn-ghost h-11 px-3 text-sm" (click)="i18n.toggle()" [attr.aria-label]="'shell.language' | t">
            <svg lucideIcon="languages" [size]="18"></svg>
            <span class="hidden sm:inline">{{ i18n.lang() === 'en' ? ('common.arabic' | t) : ('common.english' | t) }}</span>
          </button>
          <button type="button" class="btn-icon" (click)="theme.toggle()" [attr.aria-label]="(theme.theme() === 'dark' ? 'shell.lightMode' : 'shell.darkMode') | t">
            <svg [lucideIcon]="theme.theme() === 'dark' ? 'sun' : 'moon'" [size]="19"></svg>
          </button>
          <button type="button" class="btn-icon" (click)="lockScreen()" [attr.aria-label]="'shell.lock' | t" [attr.title]="'shell.lock' | t">
            <svg lucideIcon="lock" [size]="18"></svg>
          </button>
          <button type="button" class="ms-1 flex h-11 items-center gap-2 rounded-xl px-2 hover:bg-surface-2" [cdkMenuTriggerFor]="userMenu">
            <span class="grid h-8 w-8 place-items-center rounded-full bg-accent-soft text-sm font-semibold text-accent">{{ initials() }}</span>
            <svg lucideIcon="chevron-down" [size]="14" class="text-muted"></svg>
          </button>
        </div>
      </header>

      <ng-template #userMenu>
        <div cdkMenu class="card mt-1 min-w-60 p-1.5 text-sm shadow-xl">
          <div class="px-3 py-2">
            <p class="font-semibold">{{ displayName() }}</p>
            <p class="truncate text-xs text-muted">{{ auth.user()?.email }}</p>
          </div>
          <a cdkMenuItem routerLink="/settings/profile" class="flex min-h-11 items-center gap-2.5 rounded-xl px-3 py-2 hover:bg-surface-2">
            <svg lucideIcon="user-round" [size]="18"></svg> {{ 'shell.myProfile' | t }}
          </a>
          @if ((ctx.tenants()?.length ?? 0) > 1) {
            <a cdkMenuItem routerLink="/select-tenant" class="flex min-h-11 items-center gap-2.5 rounded-xl px-3 py-2 hover:bg-surface-2">
              <svg lucideIcon="building-2" [size]="18"></svg> {{ 'shell.switchBusiness' | t }}
            </a>
          }
          @if (ctx.context()?.is_platform_admin) {
            <a cdkMenuItem routerLink="/admin" class="flex min-h-11 items-center gap-2.5 rounded-xl px-3 py-2 hover:bg-surface-2">
              <svg lucideIcon="shield-check" [size]="18"></svg> {{ 'shell.platformAdmin' | t }}
            </a>
          }
          <button cdkMenuItem type="button" class="flex min-h-11 w-full items-center gap-2.5 rounded-xl px-3 py-2 text-primary hover:bg-primary-soft" (click)="lockScreen()">
            <svg lucideIcon="lock" [size]="18"></svg> {{ 'shell.lock' | t }}
          </button>
          <button cdkMenuItem type="button" class="mt-1 min-h-10 w-full border-t border-line px-3 pb-1 pt-2 text-start text-xs text-muted hover:text-ink" (click)="checkUpdates()">
            {{ 'update.version' | t: { version: updates.current.version, commit: updates.current.commit } }} · {{ 'update.check' | t }}
          </button>
        </div>
      </ng-template>

      @if (ctx.context(); as c) {
        @if (!c.operational) {
          <div class="border-b border-danger/20 bg-danger-soft px-4 py-2 text-sm text-danger">
            {{ 'shell.notOperational' | t }}
            @if (ctx.can('billing.manage')) { <a routerLink="/settings/billing" class="ms-2 font-semibold underline">{{ 'shell.goToBilling' | t }}</a> }
          </div>
        } @else if (c.subscription?.status === 'past_due') {
          <div class="border-b border-warning/30 bg-warning-soft px-4 py-2 text-sm text-ink">
            {{ 'shell.pastDueBanner' | t }}
            @if (ctx.can('billing.manage')) { <a routerLink="/settings/billing" class="ms-2 font-semibold underline">{{ 'shell.goToBilling' | t }}</a> }
          </div>
        } @else if (showTrialBanner()) {
          <div class="flex items-center justify-between gap-2 border-b border-accent/20 bg-accent-soft px-4 py-1.5 text-sm text-ink">
            <span>{{ 'shell.trialBanner' | t: { days: trialDaysLeft(), plan: i18n.pick(c.subscription?.plan_name_en, c.subscription?.plan_name_ar) } }}</span>
            <button
              type="button"
              class="btn-icon h-8 w-8 shrink-0 text-ink/70 hover:bg-black/10 hover:text-ink dark:hover:bg-white/10"
              (click)="dismissTrialBanner()"
              [attr.aria-label]="'common.close' | t"
            >
              <svg lucideIcon="x" [size]="16"></svg>
            </button>
          </div>
        }
      }

      <main class="mx-auto w-full max-w-7xl px-3 py-3 sm:px-4 lg:px-5 lg:py-4">
        <router-outlet />
      </main>

      @if (lock.isLocked()) {
        <sz-lock-screen />
      }
    </div>
  `,
})
export class AppShell {
  protected readonly ctx = inject(TenantContextService);
  protected readonly auth = inject(AuthService);
  protected readonly lock = inject(LockService);
  protected readonly i18n = inject(I18nService);
  protected readonly theme = inject(ThemeService);
  protected readonly updates = inject(AppUpdateService);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);

  protected readonly menuOpen = signal(false);
  /** Compact icon rail by default on 1024x768 (<1280px); persisted once toggled. */
  protected readonly collapsed = signal(this.initialCollapsed());
  private readonly dismissedTrialKey = signal(this.readDismissedTrial());

  protected readonly businessName = computed(() => {
    const t = this.ctx.context()?.tenant;
    return t ? this.i18n.pick(t.name, t.name_ar) : '';
  });

  protected readonly displayName = computed(() => {
    const user = this.auth.user();
    return (user?.user_metadata?.['full_name'] as string | undefined) || user?.email || '';
  });

  protected readonly initials = computed(() =>
    this.displayName()
      .split(/[\s@.]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((p) => p[0]?.toUpperCase())
      .join(''),
  );

  protected readonly trialDaysLeft = computed(() => {
    const sub = this.ctx.context()?.subscription;
    if (sub?.status !== 'trialing' || !sub.trial_ends_at) return null;
    return Math.max(0, Math.ceil((new Date(sub.trial_ends_at).getTime() - Date.now()) / 86_400_000));
  });

  private readonly trialBannerKey = computed(() => {
    const c = this.ctx.context();
    const end = c?.subscription?.trial_ends_at;
    return c?.tenant?.id && end ? `${c.tenant.id}:${end}` : null;
  });

  protected readonly showTrialBanner = computed(() => {
    if (this.trialDaysLeft() === null) return false;
    const key = this.trialBannerKey();
    return !key || this.dismissedTrialKey() !== key;
  });

  protected readonly sections = computed(() => {
    // Read signals the nav depends on so this recomputes on context/lang change.
    this.ctx.permissions();
    this.ctx.modules();
    this.i18n.lang();
    const items = visibleNav(this.ctx);
    const group = (key: NavItem['section'], label: string) => ({ key, label, items: items.filter((i) => i.section === key) });
    return [
      group('operations', this.i18n.t('nav.sectionOperations')),
      group('business', this.i18n.t('nav.sectionBusiness')),
      group('admin', this.i18n.t('nav.sectionAdmin')),
    ].filter((s) => s.items.length > 0);
  });

  constructor() {
    this.router.events
      .pipe(filter((e) => e instanceof NavigationEnd), takeUntilDestroyed())
      .subscribe(() => this.menuOpen.set(false));
  }

  protected onBranchChange(event: Event): void {
    const value = (event.target as HTMLSelectElement).value;
    this.ctx.setBranch(value || null);
  }

  protected toggleSidebar(): void {
    const next = !this.collapsed();
    this.collapsed.set(next);
    try {
      localStorage.setItem('sz.sidebar', next ? 'collapsed' : 'expanded');
    } catch {
      /* ignore storage errors */
    }
  }

  private initialCollapsed(): boolean {
    try {
      const saved = localStorage.getItem('sz.sidebar');
      if (saved === 'collapsed') return true;
      if (saved === 'expanded') return false;
    } catch {
      /* ignore storage errors */
    }
    return typeof window !== 'undefined' && window.innerWidth >= 1024 && window.innerWidth < 1280;
  }

  protected dismissTrialBanner(): void {
    const key = this.trialBannerKey();
    if (!key) return;
    this.dismissedTrialKey.set(key);
    try {
      localStorage.setItem('sz.trialBannerDismissed', key);
    } catch {
      /* ignore storage errors */
    }
  }

  private readDismissedTrial(): string | null {
    try {
      return localStorage.getItem('sz.trialBannerDismissed');
    } catch {
      return null;
    }
  }

  protected async checkUpdates(): Promise<void> {
    const found = await this.updates.check();
    // When found, the service worker downloads it and the update banner appears.
    this.toast.success(this.i18n.t(found ? 'update.downloading' : 'update.latest'));
  }

  protected lockScreen(): void {
    const tenantId = this.ctx.tenantId();
    if (!tenantId) return;
    const branchId = this.ctx.branchId() ?? this.ctx.branches().at(0)?.id ?? null;
    const branch = this.ctx.branches().find((b) => b.id === branchId);
    const branchName = branch ? this.i18n.pick(branch.name_en, branch.name_ar) : '';
    this.lock.lock({ tenantId, branchId, businessName: this.businessName(), branchName });
  }

  protected async signOut(): Promise<void> {
    this.dismissedTrialKey.set(null);
    try {
      localStorage.removeItem('sz.trialBannerDismissed');
    } catch {
      /* ignore storage errors */
    }
    await this.auth.signOut();
    this.ctx.clear();
    await this.router.navigateByUrl('/auth/login');
  }
}
