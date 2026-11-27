/**
 * Toast notification component — Solid Frosted Glass pill
 */

import { cn } from '@/lib/utils'

interface ToastProps {
  message: string | null
}

export function Toast({ message }: ToastProps) {
  if (!message) return null
  return (
    <div
      className={cn(
        'fixed bottom-6 left-1/2 -translate-x-1/2 z-50 toast-glass',
        'px-4 py-2 rounded-[12px] text-[12.5px] font-black',
        'animate-toast-in',
        'max-w-[92vw] text-center whitespace-nowrap overflow-hidden text-ellipsis flex items-center justify-center gap-1.5'
      )}
    >
      {message}
    </div>
  )
}
