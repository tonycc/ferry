import { createRouter, createWebHistory } from "vue-router";

export const router = createRouter({
  history: createWebHistory("/console/"),
  routes: [
    { path: "/", redirect: "/apps" },
    { path: "/apps", component: () => import("./views/AppList.vue"), meta: { title: "我的应用" } },
    { path: "/available", component: () => import("./views/AccessibleApps.vue"), meta: { title: "可用应用" } },
    { path: "/apps/:name", component: () => import("./views/AppDetail.vue"), props: true, meta: { title: "应用详情", back: { label: "我的应用", to: "/apps" } } },
    // agent 发给负责人的确认链接(任务 3.13);和 service.ts 的 confirmUrl 对应
    { path: "/confirmations/:id", component: () => import("./views/Confirmation.vue"), props: true, meta: { title: "确认操作" } },
    { path: "/tokens", component: () => import("./views/Tokens.vue"), meta: { title: "个人令牌" } },
    { path: "/admin", component: () => import("./views/Admin.vue"), meta: { title: "管理应用" } },
    { path: "/analytics", component: () => import("./views/Analytics.vue"), meta: { title: "运营分析" } },
    {
      path: "/analytics/failures",
      component: () => import("./views/AnalyticsFailures.vue"),
      meta: { title: "失败的发布", back: { label: "运营分析", to: "/analytics", keepQuery: ["from", "to", "app", "owner", "grain"] } },
    },
    { path: "/audit", component: () => import("./views/Audit.vue"), meta: { title: "审计日志" } },
    { path: "/certificate", component: () => import("./views/Certificate.vue"), meta: { title: "证书" } },
    { path: "/users", component: () => import("./views/Users.vue"), meta: { title: "人员" } },
    { path: "/departments", component: () => import("./views/Departments.vue"), meta: { title: "部门" } },
    { path: "/notifications", component: () => import("./views/NotificationSettings.vue"), meta: { title: "消息通知" } },
    { path: "/app-config", component: () => import("./views/AppConfig.vue"), meta: { title: "应用配置" } },
    { path: "/dingtalk", component: () => import("./views/DingTalk.vue"), meta: { title: "钉钉" } },
    { path: "/agents", component: () => import("./views/AgentCallbacks.vue"), meta: { title: "Agent 接入" } },
    { path: "/update", component: () => import("./views/Update.vue"), meta: { title: "系统更新" } },
    { path: "/:rest(.*)*", redirect: "/apps" },
  ],
});

router.afterEach((to) => {
  document.title = `${(to.meta.title as string | undefined) ?? "控制台"} - Ferry`;
});
