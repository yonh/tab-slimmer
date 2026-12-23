/** icons.ts — lucide 具名图标 → 内联 SVG（tree-shake，无字体，无外部请求） */
import {
  PanelsTopLeft, PanelLeft, PanelTop, AppWindow, Pin, PinOff, Settings, Search, X, Check, Copy, Folder, Volume2, Lock, LockOpen, Globe, ChevronDown, ChevronRight,
  Clock, RotateCcw, ExternalLink, ShieldAlert, ShieldCheck, RefreshCw, CircleAlert, CircleCheck,
  Play, Pause, ListTree, Archive, History, Layers, Info, Database, Zap, SquareArrowOutUpRight, Locate, Moon,
} from 'lucide';

type LucideNode = readonly unknown[];
type IconNodeShape = [string, Record<string, string>, IconNodeShape[]?];

const MAP: Record<string, LucideNode> = {
  brand: PanelsTopLeft, pin: Pin, pinOff: PinOff, settings: Settings, search: Search, close: X,
  check: Check, copy: Copy, folder: Folder, browser: AppWindow, audible: Volume2, lock: Lock, lockOpen: LockOpen, globe: Globe,
  clock: Clock, reopen: RotateCcw, external: ExternalLink, shieldAlert: ShieldAlert, shieldCheck: ShieldCheck,
  refresh: RefreshCw, error: CircleAlert, ok: CircleCheck, play: Play, pause: Pause, tabs: ListTree,
  archive: Archive, history: History, layers: Layers, info: Info, database: Database, zap: Zap,
  locate: Locate, open: SquareArrowOutUpRight, panelLeft: PanelLeft, panelTop: PanelTop,
  chevronDown: ChevronDown, chevronRight: ChevronRight, moon: Moon,
};

function nodeToSvg(n: IconNodeShape): string {
  const [tag, attrs, children] = n;
  const a = Object.entries(attrs ?? {})
    .map(([k, v]) => k + '="' + String(v).replace(/"/g, '&quot;') + '"')
    .join(' ');
  const inner = (children ?? []).map((c) => nodeToSvg(c as IconNodeShape)).join('');
  return '<' + tag + ' ' + a + '>' + inner + '</' + tag + '>';
}

export function renderIcon(key: string, size = 14, cls = 'ic'): string {
  const ctor = MAP[key] ?? Globe;
  const nodes = Array.isArray(ctor) ? (ctor as IconNodeShape[]) : [];
  const content = nodes.map((n) => nodeToSvg(n)).join('');
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="' + cls + ' lucide-' + key + '" aria-hidden="true">' + content + '</svg>';
}
