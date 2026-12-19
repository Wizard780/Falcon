import {
  createContext,
  useCallback,
  useContext,
  useId,
  useMemo,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react';

type IconComponent = ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }>;

export type AccordionVariant = 'divided' | 'contained' | 'separated';
export type AccordionIndicator = 'chevron' | 'plus';

interface AccordionContextValue {
  variant: AccordionVariant;
  indicator: AccordionIndicator;
  groupDisabled: boolean;
  isExpanded: (id: string) => boolean;
  toggle: (id: string) => void;
}

const AccordionContext = createContext<AccordionContextValue>({
  variant: 'divided',
  indicator: 'chevron',
  groupDisabled: false,
  isExpanded: () => false,
  toggle: () => {},
});

export interface AccordionProps {
  variant?: AccordionVariant;
  indicator?: AccordionIndicator;
  allowsMultipleExpanded?: boolean;
  expandedKeys?: ReadonlySet<string>;
  defaultExpandedKeys?: Iterable<string>;
  onExpandedChange?: (keys: Set<string>) => void;
  isDisabled?: boolean;
  className?: string;
  'aria-label'?: string;
  children?: ReactNode;
}

/**
 * Accessible collapsible accordion group inspired by BoardUI's DisclosureGroup pattern:
 * smooth cubic-bezier(0.22, 1, 0.36, 1) expansion, concentric contained/separated/divided variants,
 * subtle inner reveal motion, full ARIA disclosure semantics, and reduced-motion support.
 */
export function Accordion({
  variant = 'divided',
  indicator = 'chevron',
  allowsMultipleExpanded = false,
  expandedKeys,
  defaultExpandedKeys,
  onExpandedChange,
  isDisabled = false,
  className,
  'aria-label': ariaLabel,
  children,
}: AccordionProps) {
  const [uncontrolledKeys, setUncontrolledKeys] = useState<Set<string>>(
    () => new Set(defaultExpandedKeys ?? []),
  );

  const activeKeys = expandedKeys ?? uncontrolledKeys;

  const toggle = useCallback(
    (id: string) => {
      const next = new Set(activeKeys);
      if (next.has(id)) {
        next.delete(id);
      } else {
        if (!allowsMultipleExpanded) next.clear();
        next.add(id);
      }
      if (expandedKeys === undefined) {
        setUncontrolledKeys(next);
      }
      onExpandedChange?.(next);
    },
    [activeKeys, allowsMultipleExpanded, expandedKeys, onExpandedChange],
  );

  const isExpanded = useCallback((id: string) => activeKeys.has(id), [activeKeys]);

  const ctx = useMemo<AccordionContextValue>(
    () => ({
      variant,
      indicator,
      groupDisabled: isDisabled,
      isExpanded,
      toggle,
    }),
    [variant, indicator, isDisabled, isExpanded, toggle],
  );

  return (
    <AccordionContext.Provider value={ctx}>
      <div
        className={className ? `acc-group acc-v-${variant} ${className}` : `acc-group acc-v-${variant}`}
        data-variant={variant}
        aria-label={ariaLabel}
      >
        {children}
      </div>
    </AccordionContext.Provider>
  );
}

export interface AccordionItemProps {
  id: string;
  title: ReactNode;
  description?: ReactNode;
  badge?: ReactNode;
  meta?: ReactNode;
  icon?: IconComponent;
  headingLevel?: 2 | 3 | 4 | 5 | 6;
  isDisabled?: boolean;
  className?: string;
  children?: ReactNode;
}

function IndicatorGlyph({ kind }: { kind: AccordionIndicator }) {
  if (kind === 'plus') {
    return (
      <svg
        className="acc-indicator acc-indicator-plus"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M8 3.5v9M3.5 8h9" />
      </svg>
    );
  }
  return (
    <svg
      className="acc-indicator acc-indicator-chevron"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m4.25 6.25 3.75 3.75 3.75-3.75" />
    </svg>
  );
}

export function AccordionItem({
  id,
  title,
  description,
  badge,
  meta,
  icon: Icon,
  headingLevel = 3,
  isDisabled = false,
  className,
  children,
}: AccordionItemProps) {
  const { variant, indicator, groupDisabled, isExpanded, toggle } = useContext(AccordionContext);
  const reactId = useId();
  const triggerId = `acc-trigger-${reactId}`;
  const panelId = `acc-panel-${reactId}`;

  const expanded = isExpanded(id);
  const disabled = groupDisabled || isDisabled;
  const HeadingTag = `h${headingLevel}` as 'h2' | 'h3' | 'h4' | 'h5' | 'h6';

  return (
    <div
      className={className ? `acc-item acc-item-${variant} ${className}` : `acc-item acc-item-${variant}`}
      data-expanded={expanded ? '' : undefined}
      data-disabled={disabled ? '' : undefined}
      data-item-id={id}
    >
      <HeadingTag className="acc-heading">
        <button
          id={triggerId}
          type="button"
          className={`acc-trigger acc-trigger-${variant}`}
          aria-expanded={expanded}
          aria-controls={panelId}
          disabled={disabled}
          onClick={() => {
            if (!disabled) toggle(id);
          }}
        >
          {Icon ? <Icon className="acc-icon" aria-hidden="true" /> : null}
          <span className="acc-trigger-body">
            <span className="acc-title-row">
              <span className="acc-title">{title}</span>
              {badge ? <span className="acc-badge-slot">{badge}</span> : null}
            </span>
            {description ? <span className="acc-desc">{description}</span> : null}
          </span>
          {meta ? <span className="acc-meta">{meta}</span> : null}
          <IndicatorGlyph kind={indicator} />
        </button>
      </HeadingTag>

      <div
        id={panelId}
        role="region"
        aria-labelledby={triggerId}
        className="acc-panel"
        inert={!expanded || undefined}
      >
        <div className="acc-panel-inner">
          <div className={`acc-content acc-content-${variant}`}>{children}</div>
        </div>
      </div>
    </div>
  );
}
