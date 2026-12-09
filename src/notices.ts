/**
 * 临场限用通知的兼容入口。实现位于 restrictions.ts，
 * 这里以“通知（notices）”命名再导出，便于按通知来件语义引用。
 */
export * from "./restrictions.js";
export { restriction as notice } from "./restrictions.js";
