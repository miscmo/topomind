import * as React from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'

import { cn } from '../utils/cn'

const buttonVariants = cva(
  'inline-flex items-center justify-center whitespace-nowrap disabled:pointer-events-none disabled:opacity-50',
  {
    variants: {
      variant: {
        default: 'tm-btn tm-btn--primary',
        destructive: 'tm-btn tm-btn--danger',
        outline: 'tm-btn',
        secondary: 'tm-btn',
        ghost: 'tm-btn tm-btn--ghost',
        link: 'border-0 bg-transparent text-[color:var(--color-primary)] underline-offset-4 hover:underline',
      },
      size: {
        default: 'tm-btn--xl',
        sm: 'tm-btn--lg',
        lg: 'tm-btn--2xl',
        icon: 'tm-btn--icon',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  }
)

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : 'button'
    return (
      <Comp
        className={cn(buttonVariants({ variant, size }), className)}
        ref={ref}
        {...props}
      />
    )
  }
)
Button.displayName = 'Button'

export { Button, buttonVariants }
