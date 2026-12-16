// 访问者是谁:由 Ferry 的登录网关确认,页面通过 /whoami 读取
fetch("/whoami")
  .then((res) => res.json())
  .then((who) => {
    if (who) document.getElementById("greeting").textContent = `你好,${who.name}`;
  });

/**
 * 查这个应用能用的同事(Ferry 提供,页面里直接调用,浏览器自动带着登录状态)。
 * 只返回能打开这个应用的在职同事:{ users: [{ id, name, departments: [{ id, name }] }], total, page, pageSize }。
 * 还可以按部门筛选(department=部门 ID)、翻页(page、pageSize,每页最多 50),
 * 或按 ID 批量查(ids=ID1,ID2,离职的和不能打开应用的返回 { id, unavailable: true })。
 * 用法:searchColleagues("张").then((users) => ...)
 */
function searchColleagues(keyword) {
  return fetch("/__ferry/users?q=" + encodeURIComponent(keyword))
    .then((res) => res.json())
    .then((data) => data.users);
}
