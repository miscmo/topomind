export { default } from './GraphPage'
// 与 GraphPage 同属一个 lazy chunk：App 在首屏空闲期挂它，顺带完成整块画布 chunk 的预热。
export { default as StartupGraphWarmup } from './components/StartupGraphWarmup'
