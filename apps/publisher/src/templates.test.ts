import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_TEMPLATES_DIR, TemplateLibrary } from "./templates";

describe("TemplateLibrary.retiredDockerfiles", () => {
  it("只读文件,目录里混进子目录也不出错;没有这个目录时返回空", async () => {
    const root = await mkdtemp(join(tmpdir(), "ferry-templates-"));
    await mkdir(join(root, "demo", ".retired-dockerfiles", "stray"), { recursive: true });
    await writeFile(join(root, "demo", ".retired-dockerfiles", "2-b"), "FROM b\n");
    await writeFile(join(root, "demo", ".retired-dockerfiles", "1-a"), "FROM a\n");
    await mkdir(join(root, "bare"));
    const library = new TemplateLibrary(root);

    expect(await library.retiredDockerfiles("demo")).toEqual(["FROM a\n", "FROM b\n"]);
    expect(await library.retiredDockerfiles("bare")).toEqual([]);
    expect(await library.retiredDockerfiles("missing")).toEqual([]);
  });
});

describe("模板的依赖和基础镜像固定到确切版本(任务 5.2)", () => {
  const library = new TemplateLibrary();
  const json = async (name: string, file: string) => JSON.parse(await readFile(join(DEFAULT_TEMPLATES_DIR, name, file), "utf8"));

  it.each(["node-postgres", "static"])("%s", async (name) => {
    // 锁文件会随 get_template 发给 agent,并且和 package.json 对得上
    expect((await library.get(name))!.map((f) => f.path)).toContain("package-lock.json");
    const pkg = await json(name, "package.json");
    const { packages } = await json(name, "package-lock.json");
    expect(packages[""].dependencies).toEqual(pkg.dependencies);
    expect(packages[""].devDependencies).toEqual(pkg.devDependencies);
    // 下载地址是官方源:npm 只会把官方源的地址换成构建环境里配置的源
    for (const [path, entry] of Object.entries<{ resolved?: string }>(packages)) {
      if (path) expect(entry.resolved).toMatch(/^https:\/\/registry\.npmjs\.org\//);
    }

    const dockerfile = (await library.dockerfile(name))!;
    const images = [...dockerfile.matchAll(/^FROM (\S+)/gm)].map((m) => m[1]!).filter((image) => image !== "deps");
    expect(new Set(images).size).toBe(1);
    expect(images[0]).toMatch(/^node:\d+\.\d+\.\d+-alpine\d+\.\d+$/);
  });
});
