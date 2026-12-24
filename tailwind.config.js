/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: ["class", '[data-theme="dark"]'],
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        border: "var(--color-border)",
        input: "var(--color-border)",
        ring: "var(--color-accent-soft)",
        background: "var(--color-bg-app)",
        foreground: "var(--color-text-primary)",
        primary: {
          DEFAULT: "var(--color-primary)",
          foreground: "var(--color-text-inverse)",
        },
        secondary: {
          DEFAULT: "var(--color-bg-muted)",
          foreground: "var(--color-text-secondary)",
        },
        destructive: {
          DEFAULT: "var(--color-danger)",
          foreground: "var(--color-text-inverse)",
        },
        muted: {
          DEFAULT: "var(--color-bg-muted)",
          foreground: "var(--color-text-muted)",
        },
        accent: {
          DEFAULT: "var(--color-accent)",
          foreground: "var(--color-text-inverse)",
        },
        popover: {
          DEFAULT: "var(--color-surface)",
          foreground: "var(--color-text-primary)",
        },
        surface: "var(--color-surface)",
        card: {
          DEFAULT: "var(--color-surface)",
          foreground: "var(--color-text-primary)",
        },
      },
      fontFamily: {
        sans: "var(--font-family)",
        mono: "var(--font-family-mono)",
      },
      // Keep Tailwind's default type utilities on the same semantic scale as the
      // rest of the app. Line heights mirror Tailwind's defaults to avoid layout drift.
      fontSize: {
        xs: ["var(--font-size-base)", { lineHeight: "1rem" }],
        sm: ["var(--font-size-lg)", { lineHeight: "1.25rem" }],
        base: ["var(--font-size-xl)", { lineHeight: "1.5rem" }],
        lg: ["var(--font-size-2xl)", { lineHeight: "1.75rem" }],
        xl: ["var(--font-size-avatar)", { lineHeight: "1.75rem" }],
        "2xl": ["var(--font-size-3xl)", { lineHeight: "2rem" }],
      },
      // Radii resolve through tokens so they can be tuned in one place.
      // Minimal / Swiss scale: crisp 2/3/4/6/8/12px.
      borderRadius: {
        DEFAULT: "var(--radius-sm)",
        sm: "var(--radius-sm)",
        md: "var(--radius-md)",
        lg: "var(--radius-lg)",
        xl: "var(--radius-lg)",
        "2xl": "var(--radius-xl)",
        "3xl": "var(--radius-2xl)",
      },
      // Every named shadow now follows the theme (tokens have dedicated dark
      // values). `shadow-[arbitrary]` inline values are NOT covered — migrate
      // those to a named class or a token to get theming too.
      boxShadow: {
        sm: "var(--shadow-sm)",
        DEFAULT: "var(--shadow-md)",
        md: "var(--shadow-md)",
        lg: "var(--shadow-lg)",
        xl: "var(--shadow-xl)",
        "2xl": "var(--shadow-popover)",
      },
      transitionDuration: {
        '80': '80ms',
        '120': '120ms',
        '160': '160ms',
        '180': '180ms',
      },
    },
  },
  plugins: [
    require("tailwindcss-animate"),
    require("@tailwindcss/typography")
  ],
}

