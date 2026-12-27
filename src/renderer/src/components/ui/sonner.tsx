import { Toaster as Sonner, type ToasterProps } from 'sonner'
import { useThemeStore } from '@renderer/hooks/useTheme'
import {
  CircleCheckIcon,
  InfoIcon,
  TriangleAlertIcon,
  OctagonXIcon,
  Loader2Icon
} from 'lucide-react'

const Toaster = ({ ...props }: ToasterProps): React.JSX.Element => {
  const theme = useThemeStore((s) => s.resolved)
  return (
    <Sonner
      theme={theme}
      position="top-center"
      // Over the middle of the header, which has nothing to press, and short of the
      // first buttons of the till and of the payment and refund dialogs. Any lower
      // they sat on Cash In / Out and Card.
      offset={{ top: 8 }}
      visibleToasts={2}
      richColors
      className="toaster group"
      icons={{
        success: <CircleCheckIcon className="size-5" />,
        info: <InfoIcon className="size-5" />,
        warning: <TriangleAlertIcon className="size-5" />,
        error: <OctagonXIcon className="size-5" />,
        loading: <Loader2Icon className="size-5 animate-spin" />
      }}
      style={
        {
          '--normal-bg': 'var(--popover)',
          '--normal-text': 'var(--popover-foreground)',
          '--normal-border': 'var(--border)',
          '--border-radius': 'var(--radius)',
          // sonner's own light orange on cream has a contrast of 3.1.
          '--warning-bg': 'var(--warning-muted)',
          '--warning-text': 'var(--warning)',
          '--warning-border': 'color-mix(in oklab, var(--warning) 30%, transparent)'
        } as React.CSSProperties
      }
      toastOptions={{
        classNames: {
          toast: 'cn-toast text-base! min-h-14'
        }
      }}
      {...props}
    />
  )
}

export { Toaster }
