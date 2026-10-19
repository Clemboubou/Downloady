import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '@lib/utils'

const buttonVariants = cva(
  // ring-offset : l'anneau reste visible autour d'un bouton plein (primary, destructive).
  // [&_svg]:shrink-0 : une icône ne s'écrase plus quand le libellé manque de place.
  'no-drag inline-flex items-center justify-center gap-2 rounded-md text-sm font-semibold transition-[color,background-color,border-color,opacity] duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        // Désactivé : neutre plein plutôt qu'un safran à 50 %, qui vire au brun terne.
        default:
          'bg-primary text-primary-foreground hover:brightness-95 active:brightness-90 disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100',
        secondary: 'bg-secondary text-secondary-foreground hover:bg-border',
        outline: 'border border-input bg-transparent hover:bg-muted',
        ghost: 'hover:bg-muted',
        destructive: 'bg-destructive text-destructive-foreground hover:opacity-90'
      },
      size: {
        default: 'h-8 px-3',
        sm: 'h-7 px-2.5 text-xs',
        icon: 'h-8 w-8 shrink-0'
      }
    },
    defaultVariants: { variant: 'default', size: 'default' }
  }
)

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {}

export function Button({ className, variant, size, ...props }: ButtonProps): React.JSX.Element {
  // type="button" par défaut (surchargé par les props) : dans un <form>, un
  // bouton sans type soumet le formulaire.
  return (
    <button type="button" className={cn(buttonVariants({ variant, size, className }))} {...props} />
  )
}
