-- 应用自己的角色(示例:管理员、编辑)。Ferry 只管谁能打开应用,谁能改什么由应用自己决定。
-- 只按用户 ID 判断,姓名另存一列只用来显示(会重名、会改)。负责人不用写在这里,始终是管理员
create table members (
  user_id text primary key,
  name text not null,
  role text not null check (role in ('admin', 'editor')),
  updated_at timestamptz not null default now()
);
