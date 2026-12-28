-- 上传的文件:内容存在 Ferry 给的持久目录里(见 src/files.ts),这里只存信息
create table files (
  id uuid primary key,
  name text not null,
  type text not null,
  size bigint not null,
  uploader_id text not null,
  uploader_name text not null,
  created_at timestamptz not null default now(),
  -- 内容已经写好;没写完就中断的(关了页面、应用重启)一直是 false,过一天清理
  ready boolean not null default false,
  -- 删除时只记时间,内容过几天才清理:用备份恢复数据后,记录对应的文件还在
  deleted_at timestamptz
);
