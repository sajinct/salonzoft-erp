import { ChangeDetectionStrategy, Component, HostListener, Injectable, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { LucideDynamicIcon } from '@lucide/angular';
import { AuthService } from './auth.service';
import { I18nService, TranslatePipe } from '../i18n/i18n.service';
import { SUPABASE } from '../supabase/supabase.client';
import { TenantContextService } from '../tenant/tenant-context.service';

const STORAGE_KEY = 'sz.lock';

export interface LockState {
  tenantId: string;
  branchId: string | null;
  businessName: string;
  branchName: string;
}

@Injectable({ providedIn: 'root' })
export class LockService {
  private readonly sb = inject(SUPABASE);
  private readonly auth = inject(AuthService);
  private readonly ctx = inject(TenantContextService);
  private readonly router = inject(Router);

  readonly state = signal<LockState | null>(this.read());
  readonly isLocked = computed(() => this.state() !== null);

  lock(state: LockState): void {
    this.state.set(state);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      /* ignore storage errors */
    }
  }

  clear(): void {
    this.state.set(null);
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      /* ignore storage errors */
    }
  }

  /** Unlock the terminal with a 4-digit PIN (switches user if the PIN belongs to another staff member). */
  async unlockWithPin(pin: string): Promise<{ ok: true } | { ok: false; code: string }> {
    const lock = this.state();
    if (!lock) return { ok: true };

    const { data, error } = await this.sb.functions.invoke<{ same_user?: boolean; token_hash?: string; code?: string }>(
      'pin-unlock',
      { body: { tenant_id: lock.tenantId, branch_id: lock.branchId, pin } },
    );

    if (error) {
      let code = 'INVALID_PIN';
      try {
        const ctxBody = await (error as { context?: Response }).context?.json();
        if (ctxBody?.code) code = String(ctxBody.code);
      } catch {
        /* ignore parse errors */
      }
      return { ok: false, code };
    }

    if (!data?.same_user) {
      if (!data?.token_hash) return { ok: false, code: 'AUTH_SWITCH_FAILED' };
      await this.auth.verifyPinToken(data.token_hash);
      // Reload tenant context for the newly authenticated user in the same tenant & branch.
      this.ctx.clear();
      await this.ctx.loadTenants();
      await this.ctx.select(lock.tenantId);
      if (lock.branchId) this.ctx.setBranch(lock.branchId);
      this.clear();
      await this.router.navigateByUrl('/');
      return { ok: true };
    }

    this.clear();
    return { ok: true };
  }

  async signOutFromLock(): Promise<void> {
    this.clear();
    try {
      localStorage.removeItem('sz.trialBannerDismissed');
    } catch {
      /* ignore */
    }
    await this.auth.signOut();
    this.ctx.clear();
    await this.router.navigateByUrl('/auth/login');
  }

  private read(): LockState | null {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<LockState>;
      if (parsed?.tenantId) {
        return {
          tenantId: parsed.tenantId,
          branchId: parsed.branchId ?? null,
          businessName: parsed.businessName ?? '',
          branchName: parsed.branchName ?? '',
        };
      }
    } catch {
      /* ignore */
    }
    return null;
  }
}

@Component({
  selector: 'sz-lock-screen',
  imports: [LucideDynamicIcon, TranslatePipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="fixed inset-0 z-[1500] flex flex-col items-center justify-center bg-bg/95 px-4 py-6 backdrop-blur-md" role="dialog" aria-modal="true" [attr.aria-label]="'lock.title' | t">
      <div class="card flex w-full max-w-sm flex-col items-center p-6 shadow-2xl">
        <span class="grid h-12 w-12 place-items-center rounded-2xl bg-primary text-on-primary">
          <svg lucideIcon="lock" [size]="22"></svg>
        </span>
        <h1 class="mt-3 font-[family-name:var(--font-display)] text-xl font-semibold">{{ lock.state()?.businessName || ('app.name' | t) }}</h1>
        @if (lock.state()?.branchName) {
          <p class="mt-0.5 flex items-center gap-1.5 text-xs text-muted">
            <svg lucideIcon="store" [size]="13"></svg>{{ lock.state()?.branchName }}
          </p>
        }
        <p class="mt-3 text-sm text-muted">{{ 'lock.enterPin' | t }}</p>

        <!-- 4-digit PIN dots -->
        <div class="mt-4 flex items-center gap-4" dir="ltr" aria-live="polite">
          @for (i of [0, 1, 2, 3]; track i) {
            <span
              class="h-4 w-4 rounded-full border-2 transition-all"
              [class]="pin().length > i ? 'scale-110 border-primary bg-primary' : 'border-line bg-surface-2'"
            ></span>
          }
        </div>

        <p class="mt-3 min-h-5 text-center text-xs font-medium text-danger" role="alert">{{ error() ?? '' }}</p>

        <!-- Touch numpad -->
        <div class="mt-2 grid w-full grid-cols-3 gap-2.5" dir="ltr">
          @for (d of digits; track d) {
            <button
              type="button"
              class="btn-secondary num h-14 text-xl font-semibold"
              [disabled]="busy()"
              (click)="press(d)"
            >{{ d }}</button>
          }
          <button type="button" class="btn-ghost h-14 text-sm font-medium text-muted" [disabled]="busy() || pin().length === 0" (click)="clearPin()">
            {{ 'lock.clear' | t }}
          </button>
          <button type="button" class="btn-secondary num h-14 text-xl font-semibold" [disabled]="busy()" (click)="press('0')">0</button>
          <button type="button" class="btn-ghost h-14 text-muted" [disabled]="busy() || pin().length === 0" (click)="backspace()" [attr.aria-label]="'lock.backspace' | t">
            <svg lucideIcon="delete" [size]="22"></svg>
          </button>
        </div>

        <button type="button" class="btn-ghost mt-5 h-10 w-full text-xs text-muted hover:text-danger" [disabled]="busy()" (click)="lock.signOutFromLock()">
          <svg lucideIcon="log-out" [size]="14"></svg>{{ 'shell.signOut' | t }}
        </button>
      </div>
    </div>
  `,
})
export class LockScreen {
  protected readonly lock = inject(LockService);
  private readonly i18n = inject(I18nService);

  protected readonly digits = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
  protected readonly pin = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);

  @HostListener('window:keydown', ['$event'])
  onKeydown(event: KeyboardEvent): void {
    if (this.busy()) return;
    if (/^[0-9]$/.test(event.key)) {
      event.preventDefault();
      this.press(event.key);
    } else if (event.key === 'Backspace') {
      event.preventDefault();
      this.backspace();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      this.clearPin();
    }
  }

  protected press(digit: string): void {
    if (this.busy() || this.pin().length >= 4) return;
    this.error.set(null);
    const next = this.pin() + digit;
    this.pin.set(next);
    if (next.length === 4) void this.submit(next);
  }

  protected backspace(): void {
    if (this.busy()) return;
    this.error.set(null);
    this.pin.update((p) => p.slice(0, -1));
  }

  protected clearPin(): void {
    if (this.busy()) return;
    this.error.set(null);
    this.pin.set('');
  }

  private async submit(code: string): Promise<void> {
    this.busy.set(true);
    try {
      const res = await this.lock.unlockWithPin(code);
      if (!res.ok) {
        this.error.set(this.i18n.error(res.code));
        this.pin.set('');
      }
    } catch {
      this.error.set(this.i18n.error('INVALID_PIN'));
      this.pin.set('');
    } finally {
      this.busy.set(false);
    }
  }
}
