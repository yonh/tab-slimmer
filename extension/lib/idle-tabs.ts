interface IdleTab {
  url?: string;
  pendingUrl?: string;
  status?: string;
  active?: boolean;
  pinned?: boolean;
  audible?: boolean;
  mutedInfo?: { muted: boolean };
  discarded?: boolean;
  autoDiscardable?: boolean;
  lastAccessed?: number;
}

interface IdleCheck {
  kept: boolean;
  expectUrl: string;
  sleep: boolean;
  graceMs: number;
  now: number;
}

/** Fail closed on stale identity, access, or an in-flight navigation. */
export function idleTabProtection(tab: IdleTab, check: IdleCheck): string | null {
  if (check.kept) return 'kept tab protected';
  if (tab.active) return 'active tab protected';
  if (tab.pinned) return 'pinned tab protected';
  if (tab.audible && !tab.mutedInfo?.muted) return 'audible tab protected';
  if (!/^https?:\/\//.test(check.expectUrl) || tab.url !== check.expectUrl) return 'url drifted';
  if (tab.pendingUrl || tab.status === 'loading') return 'navigation pending';
  if (check.sleep && (tab.discarded || tab.autoDiscardable === false)) return 'tab cannot be auto-discarded';
  if (check.graceMs > 0 && (!tab.lastAccessed || check.now - tab.lastAccessed < check.graceMs)) return 'recent or unknown access';
  return null;
}
