import { useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, LoaderCircle, Trash2, X } from 'lucide-react';
import { errorMessage, lockModalScroll } from './api';

export function Modal({
  title,
  onClose,
  children,
  className = '',
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  className?: string;
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLElement>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const unlock = lockModalScroll();
    const focusables = () =>
      Array.from(
        dialogRef.current?.querySelectorAll<HTMLElement>(
          'button:not([disabled]),a[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])',
        ) ?? [],
      ).filter((element) => element.offsetParent !== null);
    const focusFirst = () => {
      const target =
        dialogRef.current?.querySelector<HTMLElement>('[autofocus],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),button:not([disabled])') ??
        dialogRef.current;
      target?.focus();
    };
    const timer = window.setTimeout(focusFirst, 0);
    const listener = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab' || !dialogRef.current) return;
      const items = focusables();
      if (!items.length) {
        event.preventDefault();
        dialogRef.current.focus();
        return;
      }
      const activeEl = document.activeElement;
      if (!dialogRef.current.contains(activeEl)) {
        event.preventDefault();
        (event.shiftKey ? items[items.length - 1] : items[0]).focus();
        return;
      }
      if (event.shiftKey && (activeEl === items[0] || activeEl === dialogRef.current)) {
        event.preventDefault();
        items[items.length - 1].focus();
      } else if (!event.shiftKey && activeEl === items[items.length - 1]) {
        event.preventDefault();
        items[0].focus();
      }
    };
    document.addEventListener('keydown', listener, true);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('keydown', listener, true);
      unlock();
      if (previous?.isConnected) previous.focus();
    };
  }, []);

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <section
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={'modal ' + className}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header>
          <h2 id={titleId}>{title}</h2>
          <button className="icon-btn" aria-label="关闭" onClick={onClose}>
            <X size={19} />
          </button>
        </header>
        {children}
      </section>
    </div>
  );
}

export function ConfirmDialog({
  title,
  confirmLabel,
  confirmTone = 'danger',
  cancelLabel = '返回',
  onClose,
  onConfirm,
  children,
}: {
  title: string;
  confirmLabel: string;
  confirmTone?: 'danger' | 'neutral';
  cancelLabel?: string;
  onClose: () => void;
  onConfirm: () => Promise<void>;
  children: React.ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function confirm() {
    setBusy(true);
    setError('');
    try {
      await onConfirm();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title={title} className="dialog-modal" onClose={busy ? () => {} : onClose}>
      <div className="confirm-message">
        <AlertTriangle size={22} aria-hidden="true" />
        <div>{children}</div>
      </div>
      {error && (
        <div className="field-error" role="alert">
          {error}
        </div>
      )}
      <div className="modal-bottom dialog-actions">
        <button type="button" className="secondary" disabled={busy} onClick={onClose}>
          {cancelLabel}
        </button>
        <button type="button" className={confirmTone === 'danger' ? 'danger-solid' : 'warn-solid'} disabled={busy} onClick={confirm}>
          {busy ? <LoaderCircle size={16} className="spin" /> : confirmTone === 'danger' ? <Trash2 size={16} /> : <X size={16} />}
          {confirmLabel}
        </button>
      </div>
    </Modal>
  );
}
