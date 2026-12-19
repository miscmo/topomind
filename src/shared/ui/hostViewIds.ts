/**
 * 宿主内置二级视图的稳定 id（设置 / 账户与工作区）。
 *
 * 放在 shared：App 路由、导航模型（features）与命令注册表（application）都要用，
 * 谁都不该为了这一个常量去反向依赖 features/layout。
 */
export const HOST_VIEW_IDS = {
  settings: 'host.settings',
  profile: 'host.profile',
} as const
