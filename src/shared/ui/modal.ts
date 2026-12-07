import { TM_MOTION } from './motion'

export const modalOverlayBaseClassName = 'fixed inset-0 flex items-center justify-center bg-[var(--color-overlay)]'

/** 浮层动效统一由 styles/motion.css 定义，这里只做契约引用（含 reduced-motion）。 */
export const modalOverlayEnterClassName = TM_MOTION.modalOverlayEnter

export const modalPanelEnterClassName = TM_MOTION.modalPanelEnter


