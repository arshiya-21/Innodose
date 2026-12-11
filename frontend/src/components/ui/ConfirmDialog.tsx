import type { ReactNode } from 'react';
import { Button } from './Button';
import { Icon } from './Icon';
import { Modal } from './Modal';
import { cn } from '@/lib/cn';

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  message: ReactNode;
  confirmLabel?: string;
  tone?: 'danger' | 'primary';
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/** Yes/No confirmation (delete etc.). Sized for touch screens on the shop floor: large text and buttons. */
export function ConfirmDialog({ open, title, message, confirmLabel = 'Delete', tone = 'danger', busy, onConfirm, onCancel }: ConfirmDialogProps) {
  const danger = tone === 'danger';
  return (
    <Modal
      open={open}
      title={title}
      onClose={onCancel}
      width="md"
      footer={
        <>
          <Button variant="secondary" size="lg" className="min-w-[120px] justify-center text-[16px]" onClick={onCancel}>Cancel</Button>
          <Button variant={danger ? 'danger' : 'primary'} size="lg" className="min-w-[120px] justify-center text-[16px]" onClick={onConfirm} loading={busy}>{confirmLabel}</Button>
        </>
      }
    >
      <div className="flex items-start gap-4 py-2">
        <span className={cn('flex h-12 w-12 shrink-0 items-center justify-center rounded-full', danger ? 'bg-red-50 text-brand-red' : 'bg-blue-50 text-dosing-blue')}>
          <Icon name={danger ? 'delete' : 'check'} size={24} />
        </span>
        <div className="pt-2.5 text-[17px] leading-relaxed text-gray-800">{message}</div>
      </div>
    </Modal>
  );
}
