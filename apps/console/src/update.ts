import { ref } from "vue";
import { api, type UpdateStatus } from "./api";

/** 系统更新状态:侧边栏提醒圆点与“系统更新”页共用一份 */
export const updateStatus = ref<UpdateStatus>();

/** 读取当前内存中的版本检查状态(永不阻塞外网) */
export async function loadUpdateStatus(): Promise<UpdateStatus> {
  updateStatus.value = await api.get<UpdateStatus>("/api/admin/update");
  return updateStatus.value;
}

/** 主动触发一次远端版本检查 */
export async function checkUpdateNow(): Promise<UpdateStatus> {
  updateStatus.value = await api.post<UpdateStatus>("/api/admin/update/check");
  return updateStatus.value;
}
