import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { t } from '../utils/i18n';
import { copyTextToClipboard } from '../utils/clipboard';
import { LABEL_COLOR_MAP, type QuickLabel } from '../utils/quickLabels';

interface FloatingQuickToolsPickerProps {
  anchorEl: HTMLElement;
  /** The selected text itself (not the anchor button's textContent). */
  getSourceText: () => string;
  onSelectLabel: (label: QuickLabel) => void;
  onSelectPhrase: (text: string) => void;
  onDismiss: () => void;
  unpainted?: boolean;
}

const PICKER_WIDTH = 276;
const GAP = 8;
const VIEWPORT_PADDING = 12;

function computePosition(anchorEl: HTMLElement) {
  const rect = anchorEl.getBoundingClientRect();
  const spaceBelow = window.innerHeight - rect.bottom;
  const flipAbove = spaceBelow < 480 && rect.top > spaceBelow;
  const top = flipAbove ? rect.top - GAP : rect.bottom + GAP;
  let left = rect.left + rect.width / 2 - PICKER_WIDTH / 2;
  left = Math.max(VIEWPORT_PADDING, Math.min(left, window.innerWidth - PICKER_WIDTH - VIEWPORT_PADDING));
  const room = flipAbove
    ? rect.top - GAP - VIEWPORT_PADDING
    : window.innerHeight - top - VIEWPORT_PADDING;
  const maxHeight = Math.max(180, Math.min(540, room));
  return { top, left, flipAbove, maxHeight };
}

interface QuickToolLabelSpec {
  id: string;
  emoji: string;
  textKey: string;
  color: string;
  tip: string;
}

const QUICK_TOOL_LABELS: QuickToolLabelSpec[] = [
  {
    id: 'qt-needs-revision',
    emoji: '🔴',
    textKey: 'Needs revision',
    color: 'red',
    tip: 'This part needs to be revised. Rewrite it to address the issue directly and concretely.',
  },
  {
    id: 'qt-confirm-first',
    emoji: '🟡',
    textKey: 'Confirm first',
    color: 'yellow',
    tip: 'Do not change this directly yet. Propose options and ask me to confirm first.',
  },
  {
    id: 'qt-add-details',
    emoji: '📝',
    textKey: 'Add details',
    color: 'blue',
    tip: 'Expand this with concrete steps, examples, or implementation details.',
  },
  {
    id: 'qt-trim-wording',
    emoji: '✂️',
    textKey: 'Make concise',
    color: 'purple',
    tip: 'Make this more concise without losing key information.',
  },
  {
    id: 'qt-verify-source',
    emoji: '🔍',
    textKey: 'Verify source',
    color: 'orange',
    tip: 'Verify this against the actual code, data, or cited source before keeping it.',
  },
];

const QUICK_TOOL_PHRASE_KEYS: string[] = [
  'Unclear here — please explain with a concrete example.',
  'This logic or fact seems wrong — please double-check.',
  'Redundant with earlier content — suggest trimming or merging.',
  'Please add boundary conditions and error handling.',
  'Inconsistent with earlier terminology — please keep it consistent.',
];

export const FloatingQuickToolsPicker: React.FC<FloatingQuickToolsPickerProps> = ({
  anchorEl,
  getSourceText,
  onSelectLabel,
  onSelectPhrase,
  onDismiss,
  unpainted = false,
}) => {
  const [position, setPosition] = useState<ReturnType<typeof computePosition> | null>(null);
  const [quoteCopied, setQuoteCopied] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  const labels = useMemo(
    () =>
      QUICK_TOOL_LABELS.map((spec) => ({
        label: {
          id: spec.id,
          emoji: spec.emoji,
          text: t(spec.textKey),
          color: spec.color,
          tip: spec.tip,
        } as QuickLabel,
        color: LABEL_COLOR_MAP[spec.color] ?? LABEL_COLOR_MAP.blue,
      })),
    []
  );

  const phrases = useMemo(() => QUICK_TOOL_PHRASE_KEYS.map((key) => t(key)), []);

  useEffect(() => {
    const update = () => setPosition(computePosition(anchorEl));
    update();
    window.addEventListener('scroll', update, true);
    window.addEventListener('resize', update);
    return () => {
      window.removeEventListener('scroll', update, true);
      window.removeEventListener('resize', update);
    };
  }, [anchorEl]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onDismiss();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [onDismiss]);

  useEffect(() => {
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target) || anchorEl.contains(target)) return;
      onDismiss();
    };
    const timer = setTimeout(() => {
      document.addEventListener('pointerdown', handlePointerDown, true);
    }, 0);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('pointerdown', handlePointerDown, true);
    };
  }, [anchorEl, onDismiss]);

  if (!position) return null;

  const handleCopyQuote = async () => {
    const raw = (getSourceText() || '').trim();
    if (!raw) {
      onDismiss();
      return;
    }
    const quoted = raw
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n');
    if (await copyTextToClipboard(quoted)) {
      setQuoteCopied(true);
      setTimeout(() => {
        onDismiss();
      }, 350);
    }
  };

  const animName = position.flipAbove ? 'qtp-in-above' : 'qtp-in-below';

  return createPortal(
    <div
      ref={ref}
      data-pn-portal=""
      data-quick-tools-picker=""
      data-floating-picker="true"
      data-pn-touch-selection-offer={unpainted ? '' : undefined}
      className="fixed z-[101]"
      style={{
        top: position.top,
        left: position.left,
        width: PICKER_WIDTH,
        ...(position.flipAbove ? { transform: 'translateY(-100%)' } : {}),
        animation: `${animName} 0.14s ease-out`,
      }}
      onMouseDown={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <style>{`
        @keyframes qtp-in-below {
          from { opacity: 0; transform: translateY(-4px) scale(0.98); }
          to   { opacity: 1; transform: translateY(0) scale(1); }
        }
        @keyframes qtp-in-above {
          from { opacity: 0; transform: translateY(4px) scale(0.98); }
          to   { opacity: 1; transform: translateY(0) scale(1); }
        }
      `}</style>
      <div
        className="bg-popover text-popover-foreground border border-border/60 rounded-xl overflow-hidden flex flex-col"
        style={{
          maxHeight: position.maxHeight,
          boxShadow: '0 20px 48px -12px rgba(0, 0, 0, 0.5), 0 4px 14px -4px rgba(0, 0, 0, 0.24)',
        }}
      >
        <div className="overflow-y-auto overscroll-contain py-1.5">
          {/* One-click labels */}
          <div className="px-3 pt-0.5 pb-1 text-[10.5px] font-semibold uppercase tracking-wider text-muted-foreground select-none">
            {t('One-click labels')}
          </div>
          {labels.map(({ label, color }) => {
            const isDark = typeof document !== 'undefined' && document.documentElement.classList.contains('dark');
            return (
              <button
                key={label.id}
                type="button"
                data-quick-tool-label={label.id}
                onClick={() => onSelectLabel(label)}
                className="w-full flex items-center gap-2.5 px-3 py-1 text-left hover:bg-muted/70 transition-colors"
              >
                <span
                  className="inline-flex items-center justify-center w-5 h-5 rounded text-xs shrink-0"
                  style={{ backgroundColor: color.bg }}
                >
                  {label.emoji}
                </span>
                <span
                  className="text-xs font-medium"
                  style={{ color: isDark ? color.darkText : color.text }}
                >
                  {label.text}
                </span>
              </button>
            );
          })}

          <div className="my-1 mx-3 h-px bg-border/50" />

          {/* Common comment phrases — prefill the composer */}
          <div className="px-3 pt-0.5 pb-1 text-[10.5px] font-semibold uppercase tracking-wider text-muted-foreground select-none">
            {t('Common feedback')}
          </div>
          {phrases.map((phrase, idx) => (
            <button
              key={QUICK_TOOL_PHRASE_KEYS[idx]}
              type="button"
              data-quick-tool-phrase={idx}
              onClick={() => onSelectPhrase(phrase)}
              className="w-full flex items-start gap-2 px-3 py-1.5 text-left text-xs leading-snug text-foreground/85 hover:text-foreground hover:bg-muted/70 transition-colors"
            >
              <span className="mt-0.5 text-muted-foreground shrink-0">
                <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M7 8h10M7 12h4m1 8l-4-4H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-3l-4 4z" />
                </svg>
              </span>
              <span className="line-clamp-2">{phrase}</span>
            </button>
          ))}
          <button
            type="button"
            data-quick-tool-suggest-edit=""
            onClick={() => onSelectPhrase(`${t('Suggest changing this to:')}\n`)}
            className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-xs font-medium text-primary hover:bg-primary/10 transition-colors"
          >
            <svg className="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 20h9M16.5 3.5a2.121 2.121 0 013 3L7 19l-4 1 1-4L16.5 3.5z" />
            </svg>
            <span>{t('Suggest replacement text')}</span>
          </button>

          <div className="my-1 mx-3 h-px bg-border/50" />

          {/* Copy as Markdown quote */}
          <button
            type="button"
            data-quick-tool-quote=""
            onClick={handleCopyQuote}
            className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-xs text-foreground/85 hover:text-foreground hover:bg-muted/70 transition-colors"
          >
            <svg className="w-3.5 h-3.5 shrink-0 text-muted-foreground" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              {quoteCopied ? (
                <path d="M5 13l4 4L19 7" />
              ) : (
                <path d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
              )}
            </svg>
            <span>{quoteCopied ? t('Copied!') : t('Copy as Markdown quote')}</span>
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};
