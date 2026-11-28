import { createContext, useContext, useId, type ReactNode } from 'react'
import { Icon } from './Icon'

const FieldContext = createContext<{ labelId: string; hintId?: string } | undefined>(undefined)

/** A titled group of settings, rendered as a card. */
export function Section({ title, children }: { title: string; children: ReactNode }): ReactNode {
  const titleId = useId()
  return (
    <section className="card overflow-hidden" aria-labelledby={titleId}>
      <h3
        id={titleId}
        className="border-b px-4 py-3 text-[12.5px] font-semibold"
        style={{ borderColor: 'var(--border)' }}
      >
        {title}
      </h3>
      <div className="flex flex-col">{children}</div>
    </section>
  )
}

export interface FieldProps {
  label: string
  hint?: string
  children: ReactNode
  /** Stacks the control under the label instead of beside it. */
  stacked?: boolean
  className?: string
}

export function Field({
  label,
  hint,
  children,
  stacked = false,
  className = '',
}: FieldProps): ReactNode {
  const id = useId()
  const labelId = id + '-label'
  const hintId = hint ? id + '-hint' : undefined
  return (
    <div className={'settings-field ' + (stacked ? 'settings-field-stacked ' : '') + className}>
      <div className="settings-field-label">
        <p id={labelId} className="text-[12.5px] font-medium">
          {label}
        </p>
        {hint ? (
          <p id={hintId} className="mt-1 text-[11.5px] leading-relaxed dim">
            {hint}
          </p>
        ) : null}
      </div>
      <div className="settings-field-control">
        <FieldContext.Provider value={{ labelId, hintId }}>{children}</FieldContext.Provider>
      </div>
    </div>
  )
}

// Toggle geometry, in pixels. Track 40x22 with an 18px knob and 2px padding
// leaves exactly 2px of clearance on either side in both states.
const TRACK_W = 40
const TRACK_H = 22
const KNOB = 18
const KNOB_PAD = 2

export interface ToggleProps {
  checked: boolean
  onChange: (value: boolean) => void
  label: string
  hint?: string
  disabled?: boolean
}

export function Toggle({
  checked,
  onChange,
  label,
  hint,
  disabled = false,
}: ToggleProps): ReactNode {
  return (
    <Field label={label} hint={hint} className="settings-toggle">
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className="relative shrink-0 rounded-full transition-colors disabled:opacity-40"
        style={{
          width: TRACK_W,
          height: TRACK_H,
          background: checked ? 'var(--accent)' : 'var(--border-strong)',
        }}
      >
        {/* Explicit left offset + translate, so the knob position never depends
            on static-position quirks: OFF sits KNOB_PAD from the left edge,
            ON sits KNOB_PAD from the right edge. */}
        <span
          className="absolute rounded-full bg-white transition-transform"
          style={{
            top: KNOB_PAD,
            left: KNOB_PAD,
            width: KNOB,
            height: KNOB,
            transform: checked ? `translateX(${TRACK_W - KNOB - KNOB_PAD * 2}px)` : 'translateX(0)',
            boxShadow: '0 1px 2px rgba(0,0,0,0.35)',
          }}
        />
      </button>
    </Field>
  )
}

export interface TextInputProps {
  value: string
  onChange: (value: string) => void
  placeholder?: string
  type?: string
  mono?: boolean
  className?: string
  disabled?: boolean
}

export function TextInput({
  value,
  onChange,
  placeholder,
  type = 'text',
  mono = false,
  className = 'input-w-lg',
  disabled = false,
}: TextInputProps): ReactNode {
  const field = useContext(FieldContext)
  return (
    <input
      className={`input ${mono ? 'input-mono' : ''} ${className}`}
      value={value}
      type={type}
      placeholder={placeholder}
      disabled={disabled}
      spellCheck={false}
      aria-labelledby={field?.labelId}
      aria-describedby={field?.hintId}
      onChange={(event) => onChange(event.target.value)}
    />
  )
}

export interface NumberInputProps {
  value: number
  onChange: (value: number) => void
  min: number
  max: number
  /** How far the −/+ buttons jump. The field's own spinner is always ±1. */
  step?: number
}

export function NumberInput({ value, onChange, min, max, step = 1 }: NumberInputProps): ReactNode {
  const field = useContext(FieldContext)
  // Native spinners (~16px) plus digits for the widest bound; never let a
  // 5-digit max be clipped the way a fixed 52px box clipped 2000.
  const digits = String(Math.max(Math.abs(min), Math.abs(max), Math.abs(value))).length
  const width = Math.max(56, 18 + digits * 9)

  return (
    <div className="flex items-center gap-1">
      <button
        type="button"
        className="btn btn-icon h-[26px] w-[26px]"
        onClick={() => onChange(Math.max(min, value - step))}
        disabled={value <= min}
        aria-label="Decrease"
      >
        −
      </button>
      <input
        className="input input-mono input-number"
        type="number"
        aria-labelledby={field?.labelId}
        aria-describedby={field?.hintId}
        value={value}
        min={min}
        max={max}
        // Fine adjustment inside the field is always a single unit; the
        // outer −/+ buttons keep the coarser `step`.
        step={1}
        style={{ width }}
        onChange={(event) => {
          const next = Number(event.target.value)
          if (Number.isFinite(next)) onChange(Math.min(max, Math.max(min, Math.round(next))))
        }}
      />
      <button
        type="button"
        className="btn btn-icon h-[26px] w-[26px]"
        onClick={() => onChange(Math.min(max, value + step))}
        disabled={value >= max}
        aria-label="Increase"
      >
        +
      </button>
    </div>
  )
}

export interface Option<T extends string | number> {
  value: T
  label: string
}

export function Choice<T extends string | number>({
  value,
  options,
  onChange,
}: {
  value: T
  options: Option<T>[]
  onChange: (value: T) => void
}): ReactNode {
  const field = useContext(FieldContext)
  return (
    // `self-start` keeps the pill bar hug its labels when the Field stacks
    // children full-width (otherwise the track stretches across the card).
    <div
      role="group"
      aria-labelledby={field?.labelId}
      className="flex w-fit max-w-full flex-wrap items-center gap-1 rounded-lg p-0.5"
      style={{ background: 'var(--panel-2)', alignSelf: 'flex-start' }}
    >
      {options.map((option) => {
        const active = option.value === value
        return (
          <button
            key={String(option.value)}
            type="button"
            aria-pressed={active}
            className="h-[24px] rounded-md px-2.5 text-[11.5px] font-medium transition-colors"
            style={{
              background: active ? 'var(--bg-elev)' : 'transparent',
              color: active ? 'var(--text)' : 'var(--text-dim)',
              boxShadow: active ? '0 1px 2px rgba(0,0,0,0.18)' : 'none',
            }}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

/** Native radio inputs let long credential choices wrap and retain keyboard navigation. */
export function RadioChoice<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T
  options: Option<T>[]
  onChange: (value: T) => void
}): ReactNode {
  const field = useContext(FieldContext)
  const name = useId()
  return (
    <div
      className="settings-radio-group"
      role="radiogroup"
      aria-labelledby={field?.labelId}
      aria-describedby={field?.hintId}
    >
      {options.map((option) => (
        <label key={option.value} className="settings-radio-option">
          <input
            type="radio"
            name={name}
            value={option.value}
            checked={option.value === value}
            onChange={() => onChange(option.value)}
          />
          <span>{option.label}</span>
        </label>
      ))}
    </div>
  )
}

export function SettingsDisclosure({
  title,
  hint,
  children,
}: {
  title: string
  hint?: string
  children: ReactNode
}): ReactNode {
  return (
    <details className="settings-disclosure">
      <summary>
        <span className="min-w-0 flex-1">
          <span className="block text-[12.5px] font-medium">{title}</span>
          {hint ? (
            <span className="mt-1 block text-[11.5px] leading-relaxed dim">{hint}</span>
          ) : null}
        </span>
        <Icon name="chevronRight" size={14} />
      </summary>
      <div className="settings-disclosure-content">{children}</div>
    </details>
  )
}
