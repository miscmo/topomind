import { type ReactNode } from 'react'
import { Menu as MantineMenu, type MenuProps } from '@mantine/core'
import { TM_MOTION } from '../../../../shared/ui/motion'

// 复刻 @blocknote/mantine 的 Menu 子菜单（sub）包装，但改了两处行为：
// 1. transitionProps 的 exitDelay 从 250 改为 0：修复块编辑菜单中相邻两组子菜单
//    （如“颜色”与“插入块”）hover 切换时，上一个子菜单仍在 250ms 淡出动画中、
//    下一个已出现，导致两个子菜单同时可见。预期：鼠标离开上一项立即关闭，再进入
//    下一项才打开下一项。
// 2. floatingStrategy="fixed"：父级块菜单（.tm-smart-block-menu）本身是
//    `overflow-y: auto` 的滚动容器。子菜单必须保留 withinPortal={false}（portal 到
//    body 后，Mantine 父 Popover 的 click-outside 会把子菜单内点击判成外部点击，
//    mousedown 就关掉整个菜单、子项 onClick 根本来不及触发），于是子菜单 DOM 留在
//    父菜单内。旧实现沿用默认的 absolute 定位：子菜单位置相对父菜单计算，既被父菜单
//    的 overflow 裁掉（子菜单展示不全、被 size 中间件按父菜单边界压扁），又作为溢出
//    内容把父菜单撑出横向/纵向滚动条。改成 fixed 后子菜单相对视口定位、不参与父滚动
//    容器的可滚动溢出，也不再被其裁剪；父菜单去掉 backdrop-filter（改为近不透明底色，
//    否则会为 fixed 后代创建包含块）后裁剪链断开。
// 时长 / 曲线统一取 TM_MOTION，与项目其它浮层的 .tm-popover-enter 对齐；
// 这里不叠加 CSS animation —— Mantine 浮层自身用 transform 定位，外加 transform
// 动画会覆盖定位，表现为「从屏幕左上角飘出来」。
// 注：@blocknote/mantine 的 Menu.tsx 用 assertEmpty(rest) 禁止从外部覆盖 transitionProps，
// 因此只能在此复制其 Sub 分支逻辑并调整。

export function SmartSubMenu({
  children,
  position,
  onOpenChange,
}: {
  children?: ReactNode
  position?: MenuProps['position']
  onOpenChange?: (open: boolean) => void
}) {
  return (
    <MantineMenu.Sub
      transitionProps={{
        duration: TM_MOTION.durationMs,
        exitDuration: TM_MOTION.exitDurationMs,
        exitDelay: 0,
        timingFunction: TM_MOTION.easing,
      }}
      withinPortal={false}
      floatingStrategy="fixed"
      middlewares={{ flip: true, shift: true, inline: false, size: true }}
      onChange={onOpenChange}
      position={position}
    >
      {children}
    </MantineMenu.Sub>
  )
}

export function SmartSubMenuTrigger({ children }: { children?: ReactNode }) {
  return <MantineMenu.Sub.Target>{children}</MantineMenu.Sub.Target>
}

export function SmartSubMenuDropdown({
  children,
  className,
}: {
  children?: ReactNode
  className?: string
}) {
  return (
    <MantineMenu.Sub.Dropdown className={className}>{children}</MantineMenu.Sub.Dropdown>
  )
}
